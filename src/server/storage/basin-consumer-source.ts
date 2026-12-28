import { Clock, Effect, Result } from "effect";
import { parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import type { AsyncBuffer } from "hyparquet";

import type { DataFile, TableMetadata } from "../../cloud/lake/iceberg.ts";
import { tableError } from "../../cloud/lake/iceberg.ts";
import {
  decodePage,
  emptySpan,
  number,
  isReceivedBy,
  originIn,
  pageBuffer,
  PAGE_ROWS,
  refused,
} from "./basin-page.ts";
import type {
  FlushReason,
  FoldProbe,
  Page,
  PageDecision,
  Position,
} from "./basin-page.ts";
import { rowReader } from "./basin-rows.ts";
import {
  appendedFiles,
  pendingSnapshots,
  read,
  recordCount,
  sid,
} from "./basin-snapshots.ts";
import { windowRows } from "./basin-text-page.ts";
import type { LakeTable } from "./event-tables.ts";
import { measuredResolver } from "./fold-telemetry.ts";
import { warnRejectedRows } from "./rejected-rows.ts";
import type { StreamOrigin } from "./stream-record.ts";

export { PAGE_ROWS } from "./basin-page.ts";
export type { Page, Position } from "./basin-page.ts";

const FILE_BUFFER_BYTES = 16 * 1024 * 1024;
export const pageSource = (file: AsyncBuffer, limit = FILE_BUFFER_BYTES) =>
  Effect.gen(function* () {
    if (file.byteLength > limit) {
      return file;
    }
    const body = yield* read(() =>
      Promise.resolve(file.slice(0, file.byteLength)),
    );
    if (body.byteLength !== file.byteLength) {
      return yield* Effect.fail(
        tableError("Short Basin file")(new Error("Incomplete file read")),
      );
    }
    return body;
  });

const COMMIT_RESERVE_MS = 5000;
const PASSED_SAVED_EVERY_MS = 1000;
const MOST_LATE = 16 * PAGE_ROWS;
export interface PageOptions {
  limit: number;
  budget: number;
  deadline?: {
    now: Effect.Effect<number>;
    startMs: number;
    budgetMs: number;
    commitReserveMs?: number;
  };
  probe?: FoldProbe;
  bufferBytes?: number;
  readRows?: typeof parquetReadObjects;
  wants?: (projectId: unknown) => boolean;
  lateThrough?: number;
  until?: Position;
  done?: () => boolean;
}
interface Scan {
  data: DataFile;
  file: AsyncBuffer;
  footer: Awaited<ReturnType<typeof parquetMetadataAsync>>;
  child: string;
  parent: string | null;
  total: number;
  finished: Position;
  relative: number;
  first: number;
}

export const consumePages = <Failure, Requirements>(
  table: Pick<LakeTable, "resolver">,
  metadata: TableMetadata,
  cursor: Position | null,
  {
    limit,
    budget,
    deadline,
    probe,
    bufferBytes = FILE_BUFFER_BYTES,
    readRows = parquetReadObjects,
    wants = () => true,
    lateThrough,
    until,
    done = () => false,
  }: PageOptions,
  commit: (
    expected: Position | null,
    page: Page,
  ) => Effect.Effect<boolean, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    let consumed = 0;
    let commits = 0;
    let rejected = 0;
    let remaining = budget;
    let expected = cursor;
    let unsaved: Pick<Page, "next" | "span"> | null = null;
    let savedMs = Number.NEGATIVE_INFINITY;
    const buffer = pageBuffer(Math.min(limit, PAGE_ROWS));
    let maxFetchSoFar = 0;
    let maxCommitSoFar = 0;
    const reserveMs = deadline?.commitReserveMs ?? COMMIT_RESERVE_MS;
    const now = deadline?.now ?? Clock.currentTimeMillis;
    const resolver = measuredResolver(table.resolver, probe);
    const stop = (status = "tick deadline reached") => ({
      consumed,
      rejected,
      status,
    });
    const sample = Effect.map(now, (deadlineDecisionMs): PageDecision => ({
      tickStartMs: deadline?.startMs ?? null,
      budgetMs: deadline?.budgetMs ?? null,
      commitReserveMs: deadline ? reserveMs : null,
      deadlineDecisionMs,
      remainingMs: deadline
        ? deadline.budgetMs - (deadlineDecisionMs - deadline.startMs)
        : null,
      maxFetchSoFarMs: maxFetchSoFar,
      maxCommitSoFarMs: maxCommitSoFar,
    }));
    const fetchCheck = Effect.gen(function* () {
      const decision = yield* sample;
      const over =
        decision.remainingMs !== null &&
        decision.remainingMs <
          decision.maxFetchSoFarMs +
            Math.max(reserveMs, decision.maxCommitSoFarMs);
      return { stop: over, decision };
    });
    const save = (page: Page & { decision: PageDecision }) =>
      Effect.gen(function* () {
        const left = page.decision.remainingMs;
        if (left !== null && left <= 0 && commits > 0) {
          return stop();
        }
        const commitStartMs = yield* now;
        const committed = yield* commit(expected, page);
        const committedMs = yield* now;
        maxCommitSoFar = Math.max(maxCommitSoFar, committedMs - commitStartMs);
        probe?.commit({
          page,
          expected,
          committed,
          commitStartMs,
          committedMs,
        });
        if (!committed) {
          return stop("concurrent tick advanced");
        }
        commits += 1;
        unsaved = null;
        savedMs = committedMs;
        consumed += page.rows.length;
        if (page.rejected) {
          rejected += page.rejected.offsets.length;
          yield* warnRejectedRows(page.rejected.reasons);
        }
        expected = page.next;
        remaining -= 1;
        if (done()) {
          return stop("share used");
        }
        return remaining === 0
          ? { consumed, rejected, status: "page budget reached" }
          : null;
      });
    const savePassed = Effect.gen(function* () {
      return unsaved === null
        ? null
        : yield* save({
            ...unsaved,
            rows: [],
            bytesOf: buffer.take().bytesOf,
            decision: yield* sample,
          });
    });
    const stopped = Effect.map(savePassed, (result) => result ?? stop());
    const scanFile = (scan: Scan) =>
      Effect.gen(function* () {
        const window = Math.min(limit, windowRows(scan.footer));
        const size = Math.min(
          yield* Effect.fromResult(number(scan.data.record_count)),
          scan.relative + scan.total - scan.first,
        );
        let { first } = scan;
        let reached = first;
        let offsets: number[] = [];
        let passed = new Map<string, StreamOrigin>();
        const position = () =>
          reached === scan.total
            ? scan.finished
            : {
                table: metadata["table-uuid"],
                parent: scan.parent,
                child: scan.child,
                offset: reached,
              };
        const flush = (reason: FlushReason, decided?: PageDecision) =>
          Effect.gen(function* () {
            const decision = decided ?? (yield* sample);
            const taken = buffer.take();
            const page = yield* Effect.fromResult(
              decodePage(taken.rows, position(), scan.child, first, {
                file: scan.data.file_path,
                bytes: taken.bytes,
                reason,
                end: reached,
                offsets,
              }),
            );
            const kept = [...passed.values()];
            first = reached;
            offsets = [];
            passed = new Map();
            return yield* save({
              ...page,
              passed: kept,
              bytesOf: taken.bytesOf,
              decision,
            });
          });
        const pass = (row: Record<string, unknown>) =>
          Effect.gen(function* () {
            reached += 1;
            buffer.pass(row);
            if (
              lateThrough !== undefined &&
              isReceivedBy(row["received_at"], lateThrough)
            ) {
              const origin = yield* Effect.fromResult(originIn(row));
              const key = JSON.stringify([
                origin?.project_id,
                origin?.distinct_id,
              ]);
              const known = passed.get(key)?.received_at;
              if (
                typeof origin?.received_at === "string" &&
                (typeof known !== "string" || origin.received_at < known)
              ) {
                passed.set(key, origin);
              }
            }
            return passed.size === MOST_LATE ? yield* flush("rows") : null;
          });
        const admit = (row: Record<string, unknown>) =>
          Effect.gen(function* () {
            if (!wants(row["project_id"])) {
              return yield* pass(row);
            }
            const before = yield* Effect.fromResult(buffer.blocks(row));
            if (before !== null) {
              const result = yield* flush(before);
              if (result) {
                return result;
              }
              if (!wants(row["project_id"])) {
                return yield* pass(row);
              }
            }
            const after = buffer.push(row);
            offsets.push(reached);
            reached += 1;
            return after === null ? null : yield* flush(after);
          });
        const rowsAt = rowReader(scan, readRows);
        let rowStart = scan.relative;
        while (rowStart < size) {
          const check = yield* fetchCheck;
          if (check.stop) {
            const result =
              reached > first ? yield* flush("deadline", check.decision) : null;
            return result ?? (yield* stopped);
          }
          const rowEnd = Math.min(size, rowStart + window);
          const fetched = yield* now;
          const raw = yield* rowsAt(rowStart, rowEnd);
          const took = (yield* now) - fetched;
          maxFetchSoFar = Math.max(maxFetchSoFar, took);
          probe?.window(raw.length, took);
          rowStart += raw.length;
          for (const row of raw) {
            const result = yield* admit(row);
            if (result) {
              return result;
            }
          }
        }
        if (reached === first) {
          return null;
        }
        if (
          offsets.length === 0 &&
          passed.size === 0 &&
          (yield* now) - savedMs < PASSED_SAVED_EVERY_MS
        ) {
          unsaved = { next: position(), span: emptySpan(scan.child) };
          return null;
        }
        return yield* flush("file-end");
      });
    if (Result.getOrThrow(number(budget)) === 0) {
      throw new Error("Invalid commit budget");
    }
    if (Result.getOrThrow(number(limit)) === 0) {
      throw new Error("Empty page budget");
    }
    const pending = yield* Effect.fromResult(
      pendingSnapshots(metadata, cursor),
    );
    let parent = cursor?.parent ?? null;
    let resume = cursor?.offset ?? 0;
    for (const snapshot of pending) {
      if (until?.child === null && until.parent === parent) {
        break;
      }
      const child = yield* Effect.fromResult(sid(snapshot["snapshot-id"]));
      if ((yield* fetchCheck).stop) {
        return yield* stopped;
      }
      const files = yield* appendedFiles({ resolver }, metadata, snapshot);
      const last = until?.child === child ? until : undefined;
      const total =
        last?.offset ?? (yield* Effect.fromResult(recordCount(files)));
      if (resume > 0 && resume >= total) {
        return yield* Effect.fromResult(refused("Invalid append offset"));
      }
      const finished = last ?? {
        table: metadata["table-uuid"],
        parent: child,
        child: null,
        offset: 0,
      };
      if (total === 0) {
        const result = yield* save({
          decision: yield* sample,
          next: finished,
          rows: [],
          span: emptySpan(child),
        });
        if (result) {
          return result;
        }
      }
      let start = 0;
      for (const data of files) {
        const size = yield* Effect.fromResult(number(data.record_count));
        const relative = Math.max(0, resume - start);
        if (relative < size && start + relative < total) {
          if ((yield* fetchCheck).stop) {
            return yield* stopped;
          }
          const source = yield* read(() =>
            Promise.resolve(
              resolver.reader(
                data.file_path,
                Result.getOrThrow(number(data.file_size_in_bytes)),
              ),
            ),
          );
          const file = yield* pageSource(source, bufferBytes);
          const footer = yield* read(() => parquetMetadataAsync(file));
          if ((yield* Effect.fromResult(number(footer.num_rows))) !== size) {
            return yield* Effect.fromResult(
              refused("Basin footer count mismatch"),
            );
          }
          const first = start + relative;
          const at = { child, parent, total, finished, relative, first };
          const result = yield* scanFile({ data, file, footer, ...at });
          if (result) {
            return result;
          }
        }
        start += size;
      }
      if (last !== undefined) {
        break;
      }
      parent = child;
      resume = 0;
    }
    return (yield* savePassed) ?? stop("caught up to pinned snapshot");
  });
