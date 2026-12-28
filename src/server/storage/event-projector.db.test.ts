import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { commitPage } from "../testing/commit-page.ts";
import { testDatabaseLayer } from "../testing/test-database.ts";
import type { Position } from "./basin-page.ts";
import type { StreamRecord } from "./stream-record.ts";

const db = testDatabaseLayer(1).pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  Layer.orDie,
);
const time = "2026-12-07T23:59:59.000Z";
const later = "2026-12-08T00:01:00.000Z";
const position = (index: number): Position => ({
  table: "fixture",
  parent: String(index),
  child: null,
  offset: 0,
});
const retry = (row: StreamRecord) => ({
  ...row,
  timestamp: later,
  received_at: later,
});
const rollback = { _tag: "RollbackFixture" } as const;

layer(Layer.merge(db, WebCryptoLayer), { excludeTestServices: true })(
  "incremental Basin projection",
  (it) => {
    it.effect(
      "projects identities, retries, group and issue edits and erasure cutoffs in PostgreSQL",
      () =>
        Effect.gen(function* test() {
          const sql = yield* PgClient.PgClient;
          yield* sql
            .withTransaction(
              Effect.gen(function* fixture() {
                yield* sql`create temporary table basin_cursor (like public.basin_cursor including all) on commit drop`;
                const [project] = yield* sql<{
                  id: number;
                }>`insert into projects(token,name) values ('phc_event_projection_test','event projection') returning id::int`;
                if (!project) {
                  return yield* Effect.die(new Error("Missing test project"));
                }
                const id = project.id;
                const event = (
                  index: number,
                  name: string,
                  actor: string,
                  properties: object,
                ): StreamRecord => ({
                  project_id: id,
                  kind: "event",
                  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
                  event: name,
                  fingerprint: name === "$exception" ? `stored-${index}` : null,
                  distinct_id: actor,
                  properties: JSON.stringify(properties),
                  timestamp: time,
                  received_at: time,
                  request_index: index,
                  session_id: null,
                });
                const apply = (index: number, rows: StreamRecord[]) =>
                  commitPage(sql, index === 1 ? null : position(index - 1), {
                    next: position(index),
                    rows,
                  });
                const anon = event(1, "click", "anon", {
                  $set: { source: "ad", x: null },
                });
                const user = event(2, "click", "user", {
                  $set: { plan: "free" },
                });
                expect(yield* apply(1, [anon, user, anon])).toBe(true);
                expect(
                  yield* sql`select count(*)::int as amount from persons where project_id=${id}`,
                ).toEqual([{ amount: 2 }]);
                expect(yield* apply(1, [event(99, "wrong", "other", {})])).toBe(
                  false,
                );
                const identify = event(3, "$identify", "user", {
                  $anon_distinct_id: "anon",
                  $set: { plan: "paid", x: 4, y: 5 },
                  $unset: ["x", "y"],
                });
                const group = event(4, "$groupidentify", "user", {
                  $group_type: "org",
                  $group_key: "green",
                  $group_set: { color: "lime" },
                });
                const exception = event(5, "$exception", "user", {
                  $exception_type: "Error",
                  $exception_message: "test",
                });
                expect(
                  yield* apply(2, [identify, group, exception, exception]),
                ).toBe(true);

                expect(
                  yield* apply(3, [
                    retry(user),
                    retry(exception),
                    retry(identify),
                    event(6, "click", "anon", {
                      $set_once: { source: "other" },
                      $set: { via: "alias" },
                    }),
                  ]),
                ).toBe(true);
                expect(
                  yield* sql`select is_identified,properties-'$creator_event_uuid' as props from persons where project_id=${id}`,
                ).toEqual([
                  {
                    is_identified: true,
                    props: { source: "ad", plan: "paid", y: 5, via: "alias" },
                  },
                ]);
                expect(
                  yield* sql`select count(*)::int as links,count(distinct person_id)::int as owners from person_distinct_ids where project_id=${id}`,
                ).toEqual([{ links: 2, owners: 1 }]);
                expect(
                  yield* sql`select group_key,group_properties from groups where project_id=${id}`,
                ).toEqual([
                  { group_key: "green", group_properties: { color: "lime" } },
                ]);
                expect(
                  yield* sql`select occurrences::int as amount from error_issues where project_id=${id}`,
                ).toEqual([{ amount: 2 }]);
                expect(
                  yield* sql`select events_first_at=${time}::timestamptz as seen from project_arrivals where project_id=${id}`,
                ).toEqual([{ seen: true }]);
                yield* sql`insert into basin_erasure(project_id,distinct_id,cutoff_received_at,profiles_through) values (${id},'gone',${time},${time}),(${id},'hidden',null,${time})`;
                const old = event(7, "stale", "gone", {
                  $set: { secret: true },
                });
                const merge = event(8, "$identify", "user", {
                  $anon_distinct_id: "gone",
                  $set: { secret: true },
                });
                const hidden = event(9, "allowed", "hidden", {
                  $set: { secret: true },
                });
                expect(yield* apply(4, [old, merge, hidden])).toBe(true);
                expect(
                  yield* apply(5, [retry(old), retry(merge), retry(hidden)]),
                ).toBe(true);
                expect(
                  yield* sql`select count(*)::int as amount from basin_receipts where project_id=${id}`,
                ).toEqual([{ amount: 14 }]);
                expect(
                  yield* sql`select count(*)::int as amount from persons where project_id=${id} and properties ? 'secret'`,
                ).toEqual([{ amount: 0 }]);
                expect(
                  yield* sql`select count(*)::int as amount from person_distinct_ids where project_id=${id}`,
                ).toEqual([{ amount: 2 }]);
                expect(
                  yield* sql`select sum(count)::int as total,sum(count) filter(where event='allowed')::int as allowed,count(distinct hour)::int as hours from event_counts where project_id=${id}`,
                ).toEqual([{ total: 12, allowed: 2, hours: 2 }]);
                expect(
                  yield* apply(6, [
                    retry(
                      event(10, "fresh", "gone", { $set: { fresh: true } }),
                    ),
                  ]),
                ).toBe(true);
                expect(
                  yield* sql`select properties-'$creator_event_uuid' as props from persons where project_id=${id} and properties ? 'fresh'`,
                ).toEqual([{ props: { fresh: true } }]);
                return yield* Effect.fail(rollback);
              }),
            )
            .pipe(
              Effect.catchIf(
                (error) => error === rollback,
                () => Effect.void,
              ),
            );
        }),
    );
  },
);
