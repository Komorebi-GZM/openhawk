import { Effect } from "effect";
import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";

import type { eventLake, SentEvent } from "./event-lake.ts";
import { microsOf, recordOf } from "./event-lake.ts";

interface Cutoff {
  readonly projectId: number;
  readonly distinctId: string;
  readonly at: number;
}

interface StoredRow {
  readonly key: string;
  readonly uuid: string;
  readonly projectId: number;
  readonly distinctId: string;
  readonly received: number;
  readonly content: string;
}

const LAKE = "s3://lake/";

const contentOf = (row: Readonly<Record<string, unknown>>) =>
  JSON.stringify(
    Object.keys(row)
      .filter((name) => row[name] !== null && row[name] !== undefined)
      .toSorted()
      .map((name) => {
        const value = row[name];
        return [name, value instanceof Date ? microsOf(value) : value];
      }),
    (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value,
  );

type Origin = Pick<StoredRow, "projectId" | "distinctId" | "received">;

const isSame = (
  left: Pick<Cutoff, "projectId" | "distinctId">,
  right: Pick<Cutoff, "projectId" | "distinctId">,
) => left.projectId === right.projectId && left.distinctId === right.distinctId;

const covers = (cutoff: Cutoff, row: Origin) =>
  isSame(cutoff, row) && row.received <= cutoff.at;

export const eraseModel = (lake: ReturnType<typeof eventLake>) => {
  const sent = new Map<string, SentEvent & { readonly content: string }>();
  const unfolded = new Set<string>();
  const cutoffs: Cutoff[] = [];
  const deletions = new Map<string, Cutoff>();
  const deletedProjects = new Map<number, number>();
  const contents = new WeakMap<Uint8Array, readonly StoredRow[]>();

  const isDeleted = (row: Origin, through = Infinity) => {
    const projectDeletedAt = deletedProjects.get(row.projectId);
    return (
      (projectDeletedAt !== undefined && projectDeletedAt <= through) ||
      cutoffs.some((cutoff) => cutoff.at <= through && covers(cutoff, row))
    );
  };

  const rowsOf = (key: string, bytes: Uint8Array) =>
    Effect.gen(function* () {
      const known = contents.get(bytes);
      if (known !== undefined) {
        return known;
      }
      const found = yield* Effect.promise(() =>
        parquetReadObjects({
          file: Uint8Array.from(bytes).buffer,
          compressors,
          parsers: { timestampFromMicroseconds: (value: bigint) => value },
        }),
      );
      const rows = found.map((row) => ({
        key,
        uuid: String(row["uuid"]),
        projectId: Number(row["project_id"]),
        distinctId: String(row["distinct_id"]),
        received: Number(row["received_at"]) / 1000,
        content: contentOf(row),
      }));
      contents.set(bytes, rows);
      return rows;
    });

  const rowsAt = (keys: readonly string[]) =>
    Effect.map(
      Effect.forEach(keys, (key) => {
        const file = lake.files.get(key);
        return file === undefined
          ? Effect.succeed([])
          : rowsOf(key, file.bytes);
      }),
      (found) => found.flat(),
    );

  const stored = Effect.suspend(() =>
    rowsAt([...lake.files.keys()].filter((key) => key.endsWith(".parquet"))),
  );

  const inTable = Effect.flatMap(lake.live, (files) =>
    rowsAt(files.map((file) => file.file_path.slice(LAKE.length))),
  );

  const heldBy = (rows: readonly StoredRow[], people: readonly string[]) => {
    const finished = people.flatMap((person) => deletions.get(person) ?? []);
    return rows
      .filter((row) => finished.some((cutoff) => covers(cutoff, row)))
      .map(({ key }) => key);
  };

  return {
    sent: (rows: readonly SentEvent[]) => {
      for (const [index, row] of rows.entries()) {
        sent.set(row.uuid, {
          ...row,
          content: contentOf(recordOf(row, index)),
        });
        unfolded.add(row.uuid);
      }
    },
    folded: () => {
      unfolded.clear();
    },
    deleted: (cutoff: Cutoff, people: readonly string[]) => {
      cutoffs.push(cutoff);
      for (const person of people) {
        deletions.set(person, cutoff);
      }
    },
    deletedProject: (projectId: number, at: number) => {
      deletedProjects.set(projectId, deletedProjects.get(projectId) ?? at);
    },
    cutoffsThrough: (through: number) =>
      cutoffs.filter(({ at }) => at <= through),
    projectsIn: (key: string, through: number) =>
      Effect.gen(function* () {
        return new Set(
          (yield* rowsAt([key]))
            .filter((row) => isDeleted(row, through))
            .map(({ projectId }) => projectId),
        );
      }),
    held: (people: readonly string[]) =>
      Effect.map(stored, (rows) => heldBy(rows, people)),
    heldInTable: (people: readonly string[]) =>
      Effect.map(inTable, (rows) =>
        heldBy(
          rows.filter(({ uuid }) => !unfolded.has(uuid)),
          people,
        ),
      ),
    manifestsWith: (people: readonly string[]) =>
      Effect.gen(function* () {
        const rows = yield* stored;
        const finished = people.flatMap(
          (person) => deletions.get(person) ?? [],
        );
        return finished
          .map(({ distinctId }) => distinctId)
          .filter(
            (id) =>
              rows.every(({ distinctId }) => distinctId !== id) &&
              cutoffs.every(
                (cutoff) =>
                  cutoff.distinctId !== id ||
                  finished.some(
                    (other) => isSame(other, cutoff) && other.at >= cutoff.at,
                  ),
              ),
          )
          .flatMap((id) => lake.holding(id));
      }),
    lost: Effect.gen(function* () {
      const rows = yield* inTable;
      const live = new Set(rows.map(({ uuid }) => uuid));
      const kept = [...sent.values()].filter(
        ({ projectId, distinctId, receivedAt }) =>
          !isDeleted({
            projectId,
            distinctId,
            received: Date.parse(receivedAt),
          }),
      );
      return {
        missing: kept.filter(({ uuid }) => !live.has(uuid)).length,
        repeated: rows.length - live.size,
        unknown: rows.filter(({ uuid }) => !sent.has(uuid)).length,
        changed: rows.filter(
          ({ uuid, content }) =>
            (sent.get(uuid)?.content ?? content) !== content,
        ).length,
      };
    }),
    due: () => {
      const people = [...deletions.keys()];
      const now = Date.now();
      return {
        pending: (completed: readonly string[]) =>
          people.filter((person) => !completed.includes(person)),
        held: Effect.map(stored, (rows) =>
          rows.filter((row) => isDeleted(row, now)).map(({ key }) => key),
        ),
      };
    },
  };
};
