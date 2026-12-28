import { PgClient } from "@effect/sql-pg";
import { Config, Context, Data, Effect, Layer, Semaphore } from "effect";

import { d1Database } from "../src/db/database.ts";
import { Sql } from "../src/db/pg.ts";
import { FoldStatus } from "../src/fold/fold.ts";
import { FoldD1 } from "../src/fold/layer-d1.ts";
import { WebCryptoLayer } from "../src/server/lib/crypto.ts";
import { commitPage } from "../src/server/storage/page-attempt.ts";
import type { StreamRecord } from "../src/server/storage/stream-record.ts";
import { commitPage as commitOn } from "../src/server/testing/commit-page.ts";
import { d1OverHttp } from "./d1-over-http.ts";

class PageRefused extends Data.TaggedError("PageRefused") {}

const position = (offset: number) => ({
  table: "browser",
  parent: "1",
  child: null,
  offset,
});

const foldOnPostgres = (rows: readonly StreamRecord[]) =>
  Effect.gen(function* () {
    const sql = yield* Sql;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`create temporary table basin_cursor (like public.basin_cursor including all) on commit drop`;
        if (!(yield* commitOn(sql, null, { next: position(0), rows }))) {
          return yield* Effect.die(new PageRefused());
        }
        return yield* Effect.void;
      }),
    );
  });

const foldInOrder = () => {
  const section = Semaphore.makeUnsafe(1);
  return (rows: readonly StreamRecord[]) =>
    section.withPermits(1)(
      Effect.gen(function* () {
        const { cursor: expected } = yield* (yield* FoldStatus).positions;
        const next = position((expected?.offset ?? 0) + 1);
        if (!(yield* commitPage(expected, { next, rows }))) {
          return yield* Effect.die(new PageRefused());
        }
        return yield* Effect.void;
      }),
    );
};

export class StandInFold extends Context.Service<
  StandInFold,
  (rows: readonly StreamRecord[]) => Effect.Effect<void, unknown>
>()("openhawk/dev/StandInFold") {}

export const postgresFold = Layer.effect(
  StandInFold,
  Effect.map(PgClient.PgClient, (sql) =>
    StandInFold.of((rows) =>
      foldOnPostgres(rows).pipe(
        Effect.provide(WebCryptoLayer),
        Effect.provideService(PgClient.PgClient, sql),
      ),
    ),
  ),
).pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.map(Config.Redacted("LAKE_STAND_IN_DATABASE"), (url) =>
        PgClient.layer({ url, maxConnections: 2 }),
      ),
    ),
  ),
);

export const d1Fold = Layer.effect(
  StandInFold,
  Effect.map(Config.Port("PORT"), (port) => {
    const inOrder = foldInOrder();
    const services = Layer.merge(
      d1Database(
        d1OverHttp(`http://127.0.0.1:${String(port)}`),
        FoldD1(Semaphore.makeUnsafe(1)),
      ),
      WebCryptoLayer,
    );
    return StandInFold.of((rows) => Effect.provide(inOrder(rows), services));
  }),
);
