import { PgClient } from "@effect/sql-pg";
import { expect } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber } from "effect";

import { adminLayer } from "../server/testing/admin-database.ts";
import {
  dialectSql,
  onDatabases,
  onEachDatabase,
  portableSql,
} from "../server/testing/databases.ts";
import { contend, leasing, leasingAll } from "../server/testing/query-slots.ts";
import { QuerySlots } from "./query-slots.ts";

const times = (count: number, projectId: number) =>
  Array.from({ length: count }, () => projectId);

const OLD_HOLDER = "00000000-0000-4000-8000-000000000001";

const claimOnOldVersion = Effect.gen(function* () {
  yield* dialectSql({
    postgres: "select 1",
    d1: "delete from query_slots where expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
  });
  return yield* dialectSql({
    postgres: `
      with free as materialized (
        select each.slot from generate_series(0, 2) as each(slot)
        where not exists (
          select 1 from query_slots held
          where held.project_id = 1 and held.lane = 'api'
            and held.slot = each.slot and held.expires_at > now()
        )
      ), chosen as materialized (
        select slot from free
        where pg_try_advisory_xact_lock(
          hashtext('openhawk-lake-slots:api:1'::text), slot)
        limit 1
      )
      insert into query_slots (project_id, lane, slot, holder, expires_at)
      select 1, 'api', slot, '${OLD_HOLDER}'::uuid, now() + interval '20 seconds'
      from chosen
      on conflict (project_id, lane, slot) do update
        set holder = excluded.holder, expires_at = excluded.expires_at
        where query_slots.expires_at <= now()
      returning slot`,
    d1: `
      insert into query_slots (project_id, lane, slot, holder, expires_at)
      select 1, 'api', free.value, '${OLD_HOLDER}',
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '20 seconds')
      from json_each('[0,1,2]') free
      where not exists (
        select 1 from query_slots held
        where held.project_id = 1 and held.lane = 'api'
          and held.slot = free.value
      )
      order by free.value limit 1
      returning slot`,
  });
});

const renewOnOldVersion = dialectSql({
  postgres: `update query_slots set expires_at = now() + interval '20 seconds'
    where project_id = 1 and holder = '${OLD_HOLDER}'::uuid`,
  d1: `update query_slots
    set expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '20 seconds')
    where project_id = 1 and holder = '${OLD_HOLDER}'`,
});

const endLeases = dialectSql({
  postgres: "update query_slots set expires_at = now()",
  d1: "update query_slots set expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
});

const refusingDeletes = Effect.acquireRelease(
  Effect.gen(function* () {
    yield* dialectSql({
      postgres: `create or replace function refuse_delete() returns trigger
        language plpgsql as $$ begin raise exception 'no deletes'; end $$`,
      d1: "select 1",
    });
    yield* dialectSql({
      postgres: `create trigger refuse_delete before delete on query_slots
        for each row execute function refuse_delete()`,
      d1: `create trigger refuse_delete before delete on query_slots
        begin select raise(abort, 'no deletes'); end`,
    });
  }),
  () =>
    dialectSql({
      postgres: "drop function refuse_delete() cascade",
      d1: "drop trigger refuse_delete",
    }),
);

onEachDatabase("QuerySlots", (it) => {
  it.effect("admits three racing SQL queries of one project", () =>
    Effect.gen(function* () {
      const { admitted, refused } = yield* contend("sql", times(10, 1));
      expect(admitted).toEqual([1, 1, 1]);
      expect(refused).toEqual(times(7, 0).map(() => "project"));
      expect((yield* contend("sql", times(3, 1))).admitted).toEqual([1, 1, 1]);
    }),
  );

  it.effect("admits two racing person queries of one project", () =>
    Effect.gen(function* () {
      const { admitted, refused } = yield* contend("person", times(6, 1));
      expect(admitted).toEqual([1, 1]);
      expect(refused).toEqual(times(4, 0).map(() => "project"));
    }),
  );

  it.effect("gives the last slot of a pool to one racing project", () =>
    Effect.gen(function* () {
      const { admitted, refused } = yield* contend("sql", [1, 2, 3, 4, 5, 6]);
      expect(admitted).toHaveLength(4);
      expect(refused).toEqual(["pool", "pool"]);
    }),
  );

  it.effect("keeps the pools apart", () =>
    Effect.gen(function* () {
      const { admitted, during } = yield* contend(
        "sql",
        [1, 1, 1, 2],
        contend("person", times(3, 1)),
      );
      expect(admitted).toEqual([1, 1, 1, 2]);
      expect(during?.admitted).toEqual([1, 1]);
    }),
  );

  it.effect("frees the slot of a query that fails or is interrupted", () =>
    Effect.gen(function* () {
      const slots = yield* QuerySlots;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const failed = yield* Effect.exit(
          slots.within("person", 1, Effect.fail("broken")),
        );
        expect(failed).toEqual(Exit.fail("broken"));
        const started = yield* Deferred.make<void>();
        const running = yield* Effect.forkChild(
          slots.within(
            "sql",
            1,
            Effect.andThen(Deferred.done(started, Exit.void), Effect.never),
          ),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(running);
      }
      expect((yield* contend("person", times(3, 1))).admitted).toEqual([1, 1]);
      expect((yield* contend("sql", times(4, 1))).admitted).toEqual([1, 1, 1]);
    }),
  );

  it.effect("leases six app and three API slots of a project at once", () =>
    Effect.gen(function* () {
      const app = yield* leasingAll("app", 1, 12);
      const api = yield* leasingAll("api", 1, 12);
      const other = yield* leasingAll("api", 2, 4);
      expect([app.admitted, api.admitted, other.admitted]).toEqual([6, 3, 3]);
      yield* Effect.all([app.finish, api.finish, other.finish]);
      expect(yield* portableSql("select * from query_slots")).toEqual([]);
    }),
  );

  it.effect("refuses no racing query while slots are free", () =>
    Effect.gen(function* () {
      const slots = yield* QuerySlots;
      for (let round = 0; round < 15; round += 1) {
        yield* Effect.all(
          times(6, 1).map((projectId) =>
            slots.leased("app", projectId, Effect.sleep("10 millis")),
          ),
          { concurrency: "unbounded" },
        );
      }
    }),
  );

  it.effect("leaves a slot to its next holder when an expired one ends", () =>
    Effect.gen(function* () {
      const late = yield* leasingAll("api", 1, 3);
      yield* endLeases;
      const next = yield* leasingAll("api", 1, 3);
      expect(next.admitted).toBe(3);
      yield* late.finish;
      expect((yield* leasing("api", 1)).admitted).toBe(false);
      yield* next.finish;
    }),
  );

  it.effect(
    "answers when a release fails, and frees the slot with its lease",
    () =>
      Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* refusingDeletes;
            const slots = yield* QuerySlots;
            const rows = yield* Effect.forEach([1, 2, 3], (at) =>
              slots.leased("api", 1, Effect.succeed(at)),
            );
            expect(rows).toEqual([1, 2, 3]);
          }),
        );
        expect((yield* leasing("api", 1)).admitted).toBe(false);
        yield* endLeases;
        const after = yield* leasingAll("api", 1, 4);
        expect(after.admitted).toBe(3);
        yield* after.finish;
      }),
  );

  it.effect(
    "shares the limit with the version before, in both directions",
    () =>
      Effect.gen(function* () {
        const two = yield* leasingAll("api", 1, 2);
        expect(yield* claimOnOldVersion).toHaveLength(1);
        expect((yield* leasing("api", 1)).admitted).toBe(false);
        expect(yield* claimOnOldVersion).toHaveLength(0);
        yield* endLeases;
        const next = yield* leasingAll("api", 1, 4);
        expect(next.admitted).toBe(3);
        yield* renewOnOldVersion;
        yield* two.finish;
        expect(yield* claimOnOldVersion).toHaveLength(0);
        yield* next.finish;
        expect(yield* claimOnOldVersion).toHaveLength(1);
      }),
  );
});

onDatabases(["postgres"])("QuerySlots beside held locks", (it) => {
  it.effect("refuses a query that never gets one of the free slots", () =>
    Effect.gen(function* () {
      const locked = yield* Deferred.make<void>();
      const asking = yield* Effect.forkChild(
        Effect.andThen(Deferred.await(locked), leasing("api", 1)),
      );
      yield* Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`select pg_advisory_xact_lock(
              hashtext('openhawk-lake-slots:api:1'::text), slot)
              from generate_series(0, 2) as slot`;
            yield* Deferred.done(locked, Exit.void);
            yield* Effect.sleep("1 second");
          }),
        );
      }).pipe(Effect.provide(adminLayer));
      expect((yield* Fiber.join(asking)).admitted).toBe(false);
      const after = yield* leasing("api", 1);
      expect(after.admitted).toBe(true);
      yield* after.finish;
    }),
  );
});
