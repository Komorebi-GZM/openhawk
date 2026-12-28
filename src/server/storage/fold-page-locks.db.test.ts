import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { ConfigProvider, Deferred, Effect, Fiber, Layer } from "effect";

import type { Sql } from "../../db/pg.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import {
  event,
  later,
  pages,
  position,
  resetFold,
} from "../testing/fold-pages.ts";
import { testDatabaseLayer } from "../testing/test-database.ts";

const otherSession = () =>
  testDatabaseLayer(1).pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
    Layer.orDie,
  );

const whileLocked = (write: (other: Sql) => Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    const locked = yield* Deferred.make<boolean>();
    const holder = yield* Effect.forkChild(
      Effect.gen(function* () {
        const other = yield* PgClient.PgClient;
        yield* other.withTransaction(
          Effect.gen(function* () {
            yield* other`select id from projects where id = 1 for update`;
            yield* write(other);
            yield* Deferred.succeed(locked, true);
            let waiting = 0;
            while (waiting === 0) {
              yield* other`select pg_stat_clear_snapshot()`;
              const [row] = yield* other<{ waiting: number }>`
                select count(*)::int as waiting from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock' and query like '%openhawk_fold_page%'`;
              waiting = row?.waiting ?? 0;
            }
          }),
        );
      }).pipe(Effect.provide(otherSession())),
    );
    yield* Deferred.await(locked);
    return { sql, holder };
  });

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "openhawk_fold_page under a concurrent project change",
  (it) => {
    it.effect(
      "sees an erasure fence committed while it waits for the project lock",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          expect(yield* commit([event(1, "click", "erin")])).toBe(true);
          const { holder } = yield* whileLocked(
            (other) =>
              other`insert into basin_erasure(project_id,distinct_id,cutoff_received_at,profiles_through)
                values (1,'erin',${later},${later})`,
          );
          const fold = yield* Effect.forkChild(
            commit([
              event(2, "click", "erin", { $set: { plan: 1 } }),
              event(3, "click", "finn"),
            ]),
          );
          yield* Fiber.join(holder);
          expect(yield* Fiber.join(fold)).toBe(true);
          expect(yield* sql`select count::int from event_counts`).toEqual([
            { count: 2 },
          ]);
          expect(
            yield* sql`select p.properties ? 'plan' as edited from persons p join person_distinct_ids d on d.person_id = p.id where d.distinct_id = 'erin'`,
          ).toEqual([{ edited: false }]);
        }),
    );

    it.effect(
      "writes nothing for a project whose deletion commits while it waits, and still moves the cursor",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          const { holder } = yield* whileLocked(
            (other) =>
              other`update projects set deleting_at = now() where id = 1`,
          );
          const fold = yield* Effect.forkChild(
            commit([event(1, "click", "gail")]),
          );
          yield* Fiber.join(holder);
          expect(yield* Fiber.join(fold)).toBe(true);
          expect(yield* sql`select state from basin_cursor`).toEqual([
            { state: position(1) },
          ]);
          expect(yield* sql`select * from basin_receipts`).toEqual([]);
          expect(yield* sql`select * from event_counts`).toEqual([]);
          expect(yield* sql`select * from person_distinct_ids`).toEqual([]);
        }),
    );

    it.effect(
      "applies a retention horizon committed while it waits for the project lock",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          const { holder } = yield* whileLocked(
            (other) =>
              other`insert into basin_retention(project_id, expired_before) values (1, ${later})`,
          );
          const fold = yield* Effect.forkChild(
            commit([
              event(1, "old", "hana"),
              { ...event(2, "new", "hana"), timestamp: later },
            ]),
          );
          yield* Fiber.join(holder);
          expect(yield* Fiber.join(fold)).toBe(true);
          expect(
            yield* sql`select event, count::int from event_counts`,
          ).toEqual([{ event: "new", count: 1 }]);
          expect(
            yield* sql`select count(*)::int as receipts from basin_receipts`,
          ).toEqual([{ receipts: 2 }]);
        }),
    );
  },
);
