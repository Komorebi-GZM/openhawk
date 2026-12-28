import { sql } from "drizzle-orm";
import { Clock, Effect, Layer, Schema, Semaphore } from "effect";

import { D1, d1ClientLayer } from "../../db/d1.ts";
import { Fold } from "../../fold/fold.ts";
import { FoldD1 } from "../../fold/layer-d1.ts";
import { PROJECT_TABLES } from "../../purge/purge.ts";
import type { SetAside } from "../storage/fold-page.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { lateBy } from "./clock.ts";
import { migratedD1 } from "./databases.ts";
import { pageOf } from "./fold-records.ts";

const decodeRows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
);

type Batch = D1["Service"]["batch"];

export const Database = Layer.unwrap(Effect.map(migratedD1, d1ClientLayer));

export const foldObject = (wrap: (batch: Batch) => Batch = (batch) => batch) =>
  Effect.gen(function* () {
    const { batch, db, rows: decoded } = yield* D1;
    const own = { batch: wrap(batch), db, rows: decoded };
    return yield* Fold.pipe(
      Effect.provide(
        FoldD1(Semaphore.makeUnsafe(1)).pipe(
          Layer.provide(Layer.succeed(D1, own)),
        ),
        { local: true },
      ),
    );
  });

export const changedBetweenReads = (
  change: (reads: number) => string | undefined,
) =>
  Layer.effect(
    D1,
    Effect.map(D1, ({ batch, db, rows: read }) => {
      let reads = 0;
      return D1.of({
        batch,
        db,
        rows: (row, query) =>
          Effect.tap(read(row, query), () => {
            reads += 1;
            const statement = change(reads);
            return statement === undefined
              ? Effect.void
              : batch([sql.raw(statement)]);
          }),
      });
    }),
  );

export const slowPattern = {
  value: "[a-z ]{1000}[A-Z]",
  text: "the quick brown fox ".repeat(500),
};

export const onceD1Answers = <Value, Failure, Requires>(
  effect: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.gen(function* () {
    const { batch, db, rows: read } = yield* D1;
    const clock = yield* Clock.Clock;
    let answered = clock.currentTimeMillisUnsafe();
    const answer = Effect.sync(() => {
      answered = clock.currentTimeMillisUnsafe();
    });
    return yield* effect.pipe(
      Effect.provideService(D1, {
        db,
        batch: (statements) => Effect.tap(batch(statements), answer),
        rows: (row, query) => Effect.tap(read(row, query), answer),
      }),
      Effect.provideService(
        Clock.Clock,
        lateBy(clock, () => answered - clock.currentTimeMillisUnsafe()),
      ),
    );
  });

export const rows = (query: string) =>
  Effect.gen(function* () {
    const { batch } = yield* D1;
    const [found = []] = yield* batch([sql.raw(query)]);
    return decodeRows(found);
  });

export const reset = Effect.gen(function* () {
  const { batch } = yield* D1;
  yield* batch([
    ...[...PROJECT_TABLES, "projects", "basin_cursor"].map(
      (table) => sql`delete from ${sql.identifier(table)}`,
    ),
    sql`insert into projects (id, token, name) values (1, 'phc_a', 'a')`,
  ]);
});

export const fold = (
  on: Fold["Service"],
  from: number | null,
  to: number,
  records: readonly StreamRecord[],
  setAside?: SetAside,
) => Effect.flatMap(pageOf(from, to, records, setAside), on.applyPage);

export const deleteAnn = (on: Fold["Service"]) =>
  on.apply({
    _tag: "DeletePersons",
    projectId: 1,
    target: { distinctIds: ["ann"] },
    flags: { deleteEvents: true, deleteRecordings: true, keepPerson: false },
  });
