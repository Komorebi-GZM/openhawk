import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";

import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import {
  clearFoldBlocked,
  commitPage,
  consumeBasin,
  consumeBasinUncounted,
  markFoldBlocked,
} from "../testing/commit-page.ts";
import { decodePage } from "./basin-page.ts";
import { EventTables } from "./event-tables.ts";
import type { StreamRecord } from "./stream-record.ts";

const sample: StreamRecord = {
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  project_id: 1,
  kind: "event",
  event: "click",
  distinct_id: "alice",
  timestamp: "2026-12-07T01:02:03.000Z",
  received_at: "2026-12-07T01:02:03.000Z",
  properties: JSON.stringify({ $set: { plan: "paid" } }),
  request_index: 0,
  session_id: null,
};
const first = { table: "test", parent: "1", child: null, offset: 0 };
const second = { ...first, parent: "2" };

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "Basin page transaction",
  (it) => {
    it.effect(
      "commits good rows past rejected ones and never advances on an aborted page",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* sql`truncate basin_cursor,basin_erasure,basin_retention,projects restart identity cascade`;
          yield* sql`insert into projects(token,name) values ('phc_test','test')`;
          const bad = { ...sample, event: "x".repeat(1601) };
          const failed = yield* Effect.fromResult(
            decodePage([bad, { ...sample, project_id: 99 }], first, "1", 0),
          );
          expect(
            Exit.isFailure(yield* Effect.exit(commitPage(sql, null, failed))),
          ).toBe(true);
          expect(yield* sql`select * from basin_cursor`).toEqual([]);
          const page = yield* Effect.fromResult(
            decodePage(
              [sample, bad, { ...sample, event: "login" }],
              first,
              "1",
              0,
            ),
          );
          expect(yield* commitPage(sql, null, page)).toBe(true);
          expect(yield* commitPage(sql, null, page)).toBe(false);
          const invalid = yield* Effect.fromResult(
            decodePage([{ ...sample, properties: "{" }], second, "2", 0),
          );
          expect(yield* commitPage(sql, first, invalid)).toBe(true);
          expect(
            yield* sql`select event from basin_receipts order by event`,
          ).toEqual([{ event: "click" }, { event: "login" }]);
          expect(yield* sql`select state from basin_cursor`).toEqual([
            { state: second },
          ]);
        }),
    );
    it.effect(
      "rolls back the whole page, resumes once, and fences retries",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* sql`truncate basin_cursor,basin_erasure,basin_retention,projects restart identity cascade`;
          yield* sql`insert into projects(token,name) values ('phc_test','test')`;
          const bad = yield* Effect.exit(
            commitPage(sql, null, {
              next: first,
              rows: [sample, { ...sample, project_id: 99 }],
            }),
          );
          expect(Exit.isFailure(bad)).toBe(true);
          expect(yield* sql`select * from basin_cursor`).toEqual([]);
          expect(yield* sql`select * from basin_receipts`).toEqual([]);
          expect(yield* sql`select * from event_counts`).toEqual([]);
          expect(yield* sql`select * from persons`).toEqual([]);
          expect(
            yield* commitPage(sql, null, {
              next: first,
              rows: [sample, sample],
            }),
          ).toBe(true);
          expect(
            yield* commitPage(sql, null, { next: first, rows: [sample] }),
          ).toBe(false);
          yield* sql`insert into basin_erasure(project_id,distinct_id,cutoff_received_at,profiles_through) values(1,'bob',${sample.received_at},${sample.received_at})`;
          const erased = {
            ...sample,
            distinct_id: "bob",
            uuid: "0193f6d2-7c1e-7000-8000-000000000002",
          };
          expect(
            yield* commitPage(sql, first, {
              next: second,
              rows: [sample, erased, { ...sample, event: "login" }],
            }),
          ).toBe(true);
          expect(
            yield* commitPage(sql, second, {
              next: { ...second, parent: "3" },
              rows: [{ ...erased, received_at: "2026-12-09T00:00:00.000Z" }],
            }),
          ).toBe(true);
          expect(
            yield* sql`select count(*)::int as amount from basin_receipts`,
          ).toEqual([{ amount: 3 }]);
          expect(
            yield* sql`select event,count::int as amount from event_counts order by event`,
          ).toEqual([
            { event: "click", amount: 1 },
            { event: "login", amount: 1 },
          ]);
          expect(
            yield* sql`select distinct_id from person_distinct_ids`,
          ).toEqual([{ distinct_id: "alice" }]);
        }),
    );
    it.effect(
      "sets a failing project's rows aside after repeated failed ticks and folds the rest",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* sql`truncate basin_cursor,basin_fold_status,basin_fold_quarantine,basin_erasure,basin_retention,projects restart identity cascade`;
          yield* sql`insert into projects(token,name) values ('phc_test','test')`;
          const page = yield* Effect.fromResult(
            decodePage(
              [
                sample,
                {
                  ...sample,
                  uuid: "0193f6d2-7c1e-7000-8000-000000000002",
                  project_id: 99,
                },
              ],
              first,
              "1",
              0,
            ),
          );
          const tick = Effect.gen(function* () {
            const exit = yield* Effect.exit(commitPage(sql, null, page));
            yield* Exit.isSuccess(exit)
              ? clearFoldBlocked(sql)
              : markFoldBlocked(sql, "tick failed");
            return Exit.isSuccess(exit);
          });
          const ticks: boolean[] = [];
          for (let count = 0; count < 4; count += 1) {
            ticks.push(yield* tick);
          }
          expect(ticks).toEqual([false, false, false, true]);
          expect(yield* sql`select state from basin_cursor`).toEqual([
            { state: first },
          ]);
          expect(
            yield* sql`select project_id::int as project, event from basin_receipts`,
          ).toEqual([{ project: 1, event: "click" }]);
          expect(
            yield* sql`select project_id::int as project, position, next, span->>'snapshot' as snapshot, rows, sqlstate, error from basin_fold_quarantine`,
          ).toEqual([
            {
              project: 99,
              position: null,
              next: first,
              snapshot: "1",
              rows: 1,
              sqlstate: "OH001",
              error: "Missing Basin project without deletion evidence",
            },
          ]);
          expect(yield* sql`select * from basin_fold_status`).toEqual([]);
        }),
    );
    it.effect.each(["42501", "40001"])(
      "holds the cursor and sets nothing aside on SQLSTATE %s, which rows can't cause",
      (state) =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* sql`truncate basin_cursor,basin_fold_status,basin_fold_quarantine,basin_erasure,basin_retention,projects restart identity cascade`;
          yield* sql`insert into projects(token,name) values ('phc_test','test')`;
          yield* sql.unsafe(`create function refuse_counts() returns trigger language plpgsql as $$
            begin raise exception 'refused' using errcode = '${state}'; end $$`);
          yield* sql`create trigger refuse_counts before insert on event_counts for each row execute function refuse_counts()`;
          const page = yield* Effect.fromResult(
            decodePage([sample], first, "1", 0),
          );
          const ticks: boolean[] = [];
          for (let count = 0; count < 5; count += 1) {
            const exit = yield* Effect.exit(commitPage(sql, null, page));
            if (Exit.isFailure(exit)) {
              yield* markFoldBlocked(sql, "tick failed");
            }
            ticks.push(Exit.isSuccess(exit));
          }
          yield* sql`drop trigger refuse_counts on event_counts`;
          yield* sql`drop function refuse_counts()`;
          expect(ticks).toEqual([false, false, false, false, false]);
          expect(yield* sql`select * from basin_cursor`).toEqual([]);
          expect(yield* sql`select * from basin_fold_quarantine`).toEqual([]);
          expect(yield* sql`select failures from basin_fold_status`).toEqual([
            { failures: 5 },
          ]);
        }),
    );
    it.effect("counts only cron's failed folds toward quarantine", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        yield* sql`truncate basin_cursor,basin_fold_status`;
        const failures = sql`select failures from basin_fold_status`;
        expect(
          Exit.isFailure(yield* Effect.exit(consumeBasinUncounted(sql))),
        ).toBe(true);
        expect(yield* failures).toEqual([]);
        yield* Effect.exit(consumeBasin(sql));
        yield* Effect.exit(consumeBasinUncounted(sql));
        expect(yield* failures).toEqual([{ failures: 1 }]);
      }).pipe(
        Effect.provideService(EventTables, {
          events: Effect.fail(new LakeTableError({ message: "no lake" })),
          identityBuilds: Effect.die("the fold builds no identities"),
        }),
      ),
    );
    it.effect("counts failed ticks per held cursor", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        yield* sql`truncate basin_cursor,basin_fold_status`;
        yield* sql`insert into basin_cursor (id, state) values (1, ${JSON.stringify(first)}::jsonb)`;
        yield* markFoldBlocked(sql, "first failure");
        yield* markFoldBlocked(sql, "second failure");
        yield* sql`update basin_cursor set state = ${JSON.stringify(second)}::jsonb`;
        yield* markFoldBlocked(sql, "third failure");
        expect(
          yield* sql`select failures, cursor from basin_fold_status`,
        ).toEqual([{ failures: 1, cursor: second }]);
      }),
    );
    it.effect(
      "records a blocked fold durably and clears it after success",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* sql`truncate basin_cursor,basin_fold_status`;
          yield* sql`insert into basin_cursor (id, state) values (1, ${JSON.stringify(first)}::jsonb)`;
          yield* markFoldBlocked(sql, "first failure");
          yield* markFoldBlocked(sql, "second failure");
          const [blocked] = yield* sql<{
            failures: number;
            error: string;
            cursor: unknown;
          }>`select failures, error, cursor from basin_fold_status where id=1`;
          expect(blocked).toEqual({
            failures: 2,
            error: "second failure",
            cursor: first,
          });
          expect(yield* sql`select state from basin_cursor`).toEqual([
            { state: first },
          ]);
          yield* clearFoldBlocked(sql);
          expect(yield* sql`select * from basin_fold_status`).toEqual([]);
          yield* clearFoldBlocked(sql);
          expect(yield* sql`select state from basin_cursor`).toEqual([
            { state: first },
          ]);
        }),
    );
  },
);
