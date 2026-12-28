import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { ConfigProvider, Deferred, Effect, Fiber, Layer } from "effect";

import type { Sql } from "../../db/pg.ts";
import { TEST_ERROR_DISTINCT_ID } from "../errors/test-error.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { event, pages, resetFold } from "../testing/fold-pages.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { testDatabaseLayer } from "../testing/test-database.ts";
import { purgeDeletedProjects } from "./project-purge.ts";
import { ReplayStore, bucketReplayStore } from "./replay-store.ts";
import { enforceRetention } from "./retention.ts";
import { SymbolStore, bucketSymbolStore } from "./symbol-store.ts";

const afterCutoff = "2026-12-07T12:05:00.000Z";
const cutoff = "2026-12-07T12:02:00.000Z";

const count = (sql: Sql, name: string) =>
  Effect.map(
    sql<{ total: number }>`
      select coalesce(sum(count), 0)::int as total from event_counts
      where project_id = 1 and event = ${name}`,
    (rows) => rows[0]?.total ?? 0,
  );

const due = (sql: Sql) =>
  sql`update basin_receipt_window set rotated_at = clock_timestamp() - interval '168 hours'`;

const rotate = (sql: Sql) =>
  Effect.map(
    sql<{
      rotated: boolean;
    }>`select openhawk_rotate_receipts(false) as rotated`,
    (rows) => rows[0]?.rotated,
  );

const advance = (sql: Sql) =>
  Effect.gen(function* () {
    yield* due(sql);
    expect(yield* rotate(sql)).toBe(true);
  });

const stores = Layer.mergeAll(
  Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
  Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
);

const currentSlot = (sql: Sql) =>
  Effect.map(
    sql<{
      slot: number;
    }>`select current_slot as slot from basin_receipt_window where id = 1`,
    (rows) => rows[0]?.slot,
  );

const receipts = (sql: Sql) =>
  sql<{ slot: number; total: number }>`
    select slot, count(*)::int as total from basin_receipts group by slot order by slot`;

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "hot receipt window",
  (it) => {
    it.effect(
      "a copy is a duplicate while its receipt is in either slot, and counts again after",
      () =>
        Effect.gen(function* windowed() {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const page = pages(sql);
          yield* page([event(1, "w_dup", "ana")]);
          expect(yield* count(sql, "w_dup")).toBe(1);
          yield* sql`update basin_receipt_window set rotated_at = clock_timestamp() - interval '167 hours 59 minutes'`;
          expect(yield* rotate(sql)).toBe(false);
          yield* advance(sql);
          expect(yield* rotate(sql)).toBe(false);
          yield* page([
            { ...event(1, "w_dup", "ana"), received_at: afterCutoff },
          ]);
          expect(yield* count(sql, "w_dup")).toBe(1);
          yield* advance(sql);
          expect(yield* receipts(sql)).toEqual([]);
          yield* page([
            { ...event(1, "w_dup", "ana"), received_at: afterCutoff },
          ]);
          expect(yield* count(sql, "w_dup")).toBe(2);
        }),
    );

    it.effect(
      "keeps erasure markers when claims expire and still applies the retention floor",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const page = pages(sql);
          const original = event(11, "w_erased", "erin");
          const retry = { ...original, received_at: afterCutoff };
          yield* page([original]);
          yield* sql`insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
          values (1, 'erin', ${cutoff})`;
          yield* advance(sql);
          yield* page([retry]);
          yield* advance(sql);
          expect(yield* receipts(sql)).toEqual([]);
          expect(
            yield* sql`select hide_after = ${original.received_at}::timestamptz as marked
          from basin_hidden_receipts where project_id = 1`,
          ).toEqual([{ marked: true }]);
          yield* page([retry]);
          expect(yield* receipts(sql)).toEqual([]);
          expect(yield* count(sql, "w_erased")).toBe(1);
          yield* sql`insert into basin_retention (project_id, expired_before) values (1, ${cutoff})`;
          yield* page([event(12, "expired", "ann")]);
          expect(yield* count(sql, "expired")).toBe(0);
        }),
    );

    it.effect(
      "keeps a receipt in the older slot until housekeeping expires it",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          yield* pages(sql)([event(1, "$exception", TEST_ERROR_DISTINCT_ID)]);
          yield* advance(sql);
          expect(yield* receipts(sql)).toHaveLength(1);
          yield* due(sql);
          yield* enforceRetention(new Date()).pipe(Effect.provide(stores));
          expect(yield* receipts(sql)).toEqual([]);
        }),
    );

    it.effect("defers rotation until an in-flight fold commits", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        yield* resetFold(sql);
        yield* due(sql);
        const locked = yield* Deferred.make<boolean>();
        const release = yield* Deferred.make<boolean>();
        const session = testDatabaseLayer(1).pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
          Layer.orDie,
        );
        const holder = yield* Effect.forkChild(
          Effect.gen(function* () {
            const other = yield* PgClient.PgClient;
            yield* other.withTransaction(
              Effect.gen(function* () {
                yield* pages(other)([event(1, "click", "ann")]);
                yield* Deferred.succeed(locked, true);
                yield* Deferred.await(release);
              }),
            );
          }).pipe(Effect.provide(session)),
        );
        yield* Deferred.await(locked);
        expect(yield* rotate(sql)).toBe(false);
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(holder);
        expect(yield* rotate(sql)).toBe(true);
        expect(yield* count(sql, "click")).toBe(1);
      }),
    );

    it.effect(
      "a non-owner rotates with EXECUTE and TRUNCATE on the slots, and fails without TRUNCATE",
      () =>
        Effect.gen(function* nonOwner() {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          yield* sql.unsafe(`do $$ begin
            if not exists (select from pg_roles where rolname = 'receipt_rotator') then
              create role receipt_rotator nologin nosuperuser noinherit; end if; end $$`);
          for (const statement of [
            "grant usage on schema public to receipt_rotator",
            "grant select, update on basin_receipt_window to receipt_rotator",
            "grant execute on function openhawk_rotate_receipts(boolean) to receipt_rotator",
            "revoke truncate on basin_receipts_0, basin_receipts_1 from receipt_rotator",
          ]) {
            yield* sql.unsafe(statement);
          }
          yield* due(sql);
          const asRotator = sql.withTransaction(
            Effect.gen(function* rotateAs() {
              yield* sql.unsafe("set local role receipt_rotator");
              return yield* rotate(sql);
            }),
          );
          const before = yield* currentSlot(sql);
          const denied = yield* Effect.flip(asRotator);
          expect(denied.reason).toHaveProperty("_tag", "AuthorizationError");
          expect(yield* currentSlot(sql)).toBe(before);
          yield* sql.unsafe(
            "grant truncate on basin_receipts_0, basin_receipts_1 to receipt_rotator",
          );
          expect(yield* asRotator).toBe(true);
          expect(yield* currentSlot(sql)).toBe(1 - (before ?? 0));
        }),
    );

    it.effect(
      "project purge deletes receipts in both slots, and nothing of another project",
      () =>
        Effect.gen(function* purged() {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          yield* sql`insert into projects(token,name) values ('phc_test_2','other')`;
          yield* sql`
            insert into basin_receipts (project_id, uuid, event, utc_day, received_at, slot)
            select project, gen_random_uuid(), 'x', 0, now(), s
            from generate_series(0, 1) s, (values (1), (2)) v(project), generate_series(1, 3) g
            order by s, g, case when s = 0 then -project else project end`;
          yield* sql`insert into basin_hidden_receipts(project_id, uuid, event, hide_after)
            select project, gen_random_uuid(), 'x', now() from (values (1), (2)) v(project)`;
          yield* sql`update projects set deleting_at = now() - interval '1 hour' where id = 2`;
          yield* purgeDeletedProjects().pipe(Effect.provide(stores));
          expect(
            yield* sql`select project_id::int as project from basin_hidden_receipts`,
          ).toEqual([{ project: 1 }]);
          expect(
            yield* sql`
              select project_id::int as project, slot, count(*)::int as total from basin_receipts
              group by 1, 2 order by 1, 2`,
          ).toEqual([
            { project: 1, slot: 0, total: 3 },
            { project: 1, slot: 1, total: 3 },
          ]);
        }),
    );
  },
);
