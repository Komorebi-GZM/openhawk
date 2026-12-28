import { PgClient } from "@effect/sql-pg";
import { describe, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { at as pageAt, resetFold } from "../testing/fold-pages.ts";
import {
  block,
  during,
  sessionEnd,
  sessionStart,
} from "./fold-page.fixtures.ts";
import { blockRow } from "./fold-page.ts";
import type { RecordingInfo } from "./stream-replay.ts";

const freshFold = Layer.effectDiscard(
  Effect.flatMap(PgClient.PgClient, resetFold),
);

const at = Date.parse(pageAt);

const write = (chunks: readonly RecordingInfo[]) =>
  Effect.gen(function* writeBlocks() {
    const sql = yield* PgClient.PgClient;
    yield* sql.unsafe(
      "select openhawk_fold_project(1, '[]'::jsonb, $1::jsonb, '[]'::jsonb, '')",
      [
        JSON.stringify(
          chunks.map((chunk, order) => ({
            pos: order,
            decoded: true,
            distinct_id: chunk.distinctId,
            received_at: new Date(at).toISOString(),
            ...blockRow(chunk),
          })),
        ),
      ],
    );
  });

const query = (text: string, params: readonly unknown[]) =>
  Effect.flatMap(PgClient.PgClient, (sql) =>
    sql.unsafe<Record<string, unknown>>(text, params),
  );
const sessionRow = (sessionId: string) =>
  Effect.map(
    query(
      "select distinct_id, (extract(epoch from first_timestamp) * 1000)::bigint as first, (extract(epoch from last_timestamp) * 1000)::bigint as last from session_recordings where session_id = $1",
      [sessionId],
    ),
    (rows) => rows[0],
  );
const blocksOf = (sessionId: string) =>
  Effect.map(
    query(
      "select object_key from session_recording_blocks where session_id = $1 order by object_key",
      [sessionId],
    ),
    (rows) => rows.map((row) => row["object_key"]),
  );
const expected = (winners: readonly RecordingInfo[]) => ({
  distinct_id: winners[0]?.distinctId,
  first: BigInt(Math.min(...winners.map((item) => sessionStart(item)))),
  last: BigInt(Math.max(...winners.map((item) => sessionEnd(item)))),
});

describe("recording blocks through openhawk_fold_project", () => {
  layer(adminLayer, { excludeTestServices: true })((suite) => {
    suite.layer(freshFold, { buildPerTest: true })((it) => {
      it.effect("stores and credits the first input copy of each block", () =>
        Effect.gen(function* test() {
          const stored = block(9, "stored", 0, 2000);
          yield* write([stored]);
          const first = block(1, "first", 2000, 5000);
          const filler = Array.from({ length: 40 }, (_unused, index) =>
            block(100 + index, `filler-${index}`, 1000, 2000),
          );
          yield* write([
            first,
            ...filler,
            during(
              {
                ...stored,
                objectKey: "retry",
              },
              { sessionFirstMs: 0 },
            ),
            block(1, "other-range", 4000, 70_000),
            { ...first, objectKey: "same-range" },
            during(
              {
                ...first,
                objectKey: "same-range-wider",
              },
              { sessionFirstMs: at - 90_000 },
            ),
          ]);
          const keys = yield* query(
            "select uuid::text as uuid, object_key from session_recording_blocks where uuid in ($1, $2)",
            [first.uuid, stored.uuid],
          );
          expect(
            Object.fromEntries(
              keys.map((row) => [row["uuid"], row["object_key"]]),
            ),
          ).toEqual({ [first.uuid]: "first", [stored.uuid]: "stored" });
          expect(yield* sessionRow("s1")).toMatchObject({
            first: BigInt(sessionStart(first)),
            last: BigInt(sessionEnd(first)),
          });
        }),
      );

      it.effect(
        "a wider losing copy (same range) does not widen a new session",
        () =>
          Effect.gen(function* test() {
            const first = block(1, "first", 2000, 5000);
            const other = block(2, "other", 3000, 5000);
            const loser = during(
              {
                ...first,
                objectKey: "loser",
                distinctId: "someone-else",
              },
              {
                sessionFirstMs: at - 90 * 86_400_000,
                sessionLastMs: at + 90_000,
              },
            );
            yield* write([first, other, loser]);
            expect(yield* blocksOf("s1")).toEqual(["first", "other"]);
            expect(yield* sessionRow("s1")).toMatchObject(
              expected([first, other]),
            );
          }),
      );

      it.effect(
        "a losing copy with another range does not widen a new session",
        () =>
          Effect.gen(function* test() {
            const first = block(1, "first", 2000, 5000);
            const loser = during(
              {
                ...block(1, "loser-range", 60_000, 70_000),
              },
              { sessionFirstMs: at - 70_000 },
            );
            yield* write([first, loser]);
            expect(yield* blocksOf("s1")).toEqual(["first"]);
            expect(yield* sessionRow("s1")).toMatchObject(expected([first]));
          }),
      );

      it.effect(
        "a new session's first timestamp follows the stored copies",
        () =>
          Effect.gen(function* test() {
            const first = block(1, "first", 2000, 5000);
            const loser = during(
              {
                ...first,
                objectKey: "loser",
              },
              { sessionFirstMs: at - 40 * 86_400_000 },
            );
            yield* write([first, loser]);
            expect((yield* sessionRow("s1"))?.["first"]).toBe(
              BigInt(sessionStart(first)),
            );
          }),
      );

      it.effect(
        "gives a new session its first actor and the widest window of stored blocks",
        () =>
          Effect.gen(function* test() {
            const first = { ...block(1, "first", 0, 10), distinctId: "user-1" };
            const later = during(
              {
                ...block(2, "later", 1000, 10),
                distinctId: "u2",
              },
              { sessionFirstMs: at + 10 - 10_000, sessionLastMs: at + 9000 },
            );
            const dropped = during(
              {
                ...first,
                objectKey: "dropped",
                distinctId: "u3",
              },
              { sessionFirstMs: at - 900_000 },
            );
            yield* write([first, dropped, later]);
            expect(yield* blocksOf("s1")).toEqual(["first", "later"]);
            expect(yield* sessionRow("s1")).toMatchObject(
              expected([first, later]),
            );
          }),
      );

      it.effect("existing sessions are unaffected (control)", () =>
        Effect.gen(function* test() {
          const first = block(1, "first", 2000, 5000);
          yield* write([first]);
          const loser = during(
            {
              ...first,
              objectKey: "loser",
            },
            { sessionFirstMs: at - 90_000 },
          );
          yield* write([loser]);
          expect(yield* sessionRow("s1")).toMatchObject(expected([first]));
        }),
      );
    });
  });
});
