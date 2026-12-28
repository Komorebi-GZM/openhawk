import { Effect, Schema } from "effect";

import { Fold } from "../../fold/fold.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { CURSOR_ID } from "../storage/basin-cursor.ts";
import { foldPageOf } from "../storage/fold-page.ts";
import type { SetAside } from "../storage/fold-page.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { portableSql } from "./databases.ts";
import { position } from "./fold-pages.ts";

const HASH = "a".repeat(64);
const uuidOf = (index: number) =>
  `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`;

export const block = (
  index: number,
  session: string,
  actor: string,
  receivedAt: string,
): StreamRecord => {
  const startMs = Date.parse("2026-12-07T12:00:00.000Z") + index * 1000;
  const uuid = uuidOf(index);
  const stamp = String(startMs).padStart(13, "0");
  return {
    project_id: 1,
    kind: "recording",
    uuid,
    event: "$recording_info",
    distinct_id: actor,
    properties: JSON.stringify({
      projectId: 1,
      sessionId: session,
      uuid,
      distinctId: actor,
      objectKey: `p/1/s/${session}/${stamp}-${stamp}-${uuid}-${HASH}.10.jsonl.gz`,
      startMs,
      endMs: startMs,
      size: 10,
      snapshotSource: "web",
      snapshotLibrary: "web",
      clockErrorMinutes: 0,
      firstUrl: null,
      snapshots: [
        {
          uuid,
          firstMs: startMs,
          sessionFirstMs: startMs,
          sessionLastMs: startMs,
          clickCount: 1,
          keypressCount: 0,
          mouseActivityCount: 0,
          consoleLogCount: 0,
          consoleWarnCount: 0,
          consoleErrorCount: 0,
          activeMilliseconds: 0,
          eventCount: 2,
        },
      ],
    }),
    timestamp: new Date(startMs).toISOString(),
    received_at: receivedAt,
    request_index: index,
    session_id: session,
  };
};

export const pageOf = (
  from: number | null,
  to: number,
  rows: readonly StreamRecord[],
  setAside?: SetAside,
) =>
  foldPageOf(
    from === null ? null : position(from),
    { next: position(to), rows },
    CURSOR_ID,
    setAside,
  ).pipe(Effect.provide(WebCryptoLayer));

export const foldRows = (
  from: number | null,
  to: number,
  rows: readonly StreamRecord[],
  setAside?: SetAside,
) =>
  Effect.gen(function* () {
    const fold = yield* Fold;
    return yield* fold.applyPage(yield* pageOf(from, to, rows, setAside));
  });

const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
);

const plain = (value: unknown): unknown => {
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return typeof value === "string" && value.startsWith("{")
    ? parsed(value)
    : value;
};

export const stored = (query: string) =>
  Effect.map(portableSql(query), (rows) =>
    decodeRows(rows).map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([column, value]) => [column, plain(value)]),
      ),
    ),
  );
