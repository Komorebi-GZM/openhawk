import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { SqlError, UnknownError } from "effect/sql/SqlError";

import { WebCryptoLayer } from "../server/lib/crypto.ts";
import { CURSOR_ID } from "../server/storage/basin-cursor.ts";
import { foldPageOf } from "../server/storage/fold-page.ts";
import {
  Database,
  fold,
  foldObject,
  reset,
  rows,
} from "../server/testing/d1-fold.ts";
import { event, position } from "../server/testing/fold-pages.ts";
import type { Fold } from "./fold.ts";

const APPLIED = { _tag: "Applied", quarantined: [] };
const PEOPLE = 24;
const visits = rows("select sum(count) as count from event_counts");
const cursors = rows("select state from basin_cursor");
const actors = Array.from({ length: PEOPLE }, (_item, index) => `p-${index}`);
const turns = [1, 2].flatMap((turn) =>
  actors.map((actor, index) =>
    event(turn * 100 + index, "$set", actor, {
      $set: { turn },
      $set_once: { [`first-${turn}`]: turn },
    }),
  ),
);

const largeProfiles = (on: Fold["Service"]) =>
  Effect.gen(function* () {
    yield* reset;
    const bulk = "x".repeat(650_000);
    for (const [index, actor] of actors.entries()) {
      yield* fold(on, index === 0 ? null : index, index + 1, [
        event(index, "$set", actor, { $set: { bulk } }),
      ]);
    }
  });

const stopsAfterOnePart = () => {
  let writes = 0;
  return foldObject((batch) => (statements) => {
    const writing = statements.some((statement) =>
      JSON.stringify(statement.getSQL().queryChunks).includes(
        "insert into basin_receipts",
      ),
    );
    writes += writing ? 1 : 0;
    const cause = new Error("Network connection lost.");
    return writes === 2
      ? Effect.fail(
          new SqlError({
            reason: new UnknownError({ cause, message: cause.message }),
          }),
        )
      : batch(statements);
  });
};

const rotate = (on: Fold["Service"]) =>
  Effect.andThen(
    rows(
      "update basin_receipt_window set rotated_at = '2020-01-01T00:00:00.000Z'",
    ),
    on.apply({ _tag: "RotateReceipts", behind: false }),
  );

const folded = rows(`select properties ->> '$.turn' as turn,
  properties ->> '$."first-1"' as first, properties ->> '$."first-2"' as second,
  count(*) as people from persons group by 1, 2, 3`);
const EVERY_TURN = [{ turn: 2, first: 1, second: 2, people: PEOPLE }];

layer(Database, { excludeTestServices: true })(
  "A page of large profiles on D1",
  (it) => {
    it.effect(
      "finishes after stopping part of the way, however late the receipts rotate",
      () =>
        Effect.gen(function* () {
          const steady = yield* foldObject();
          yield* largeProfiles(steady);
          yield* Effect.flip(
            fold(yield* stopsAfterOnePart(), PEOPLE, PEOPLE + 1, turns),
          );
          const [half] = yield* visits;
          expect(half?.["count"]).toBeGreaterThan(PEOPLE);
          expect(half?.["count"]).toBeLessThan(PEOPLE * 3);
          yield* rows(
            "insert into basin_receipt_window (id, current_slot, rotated_at) values (1, 0, '2020-01-01T00:00:00.000Z') on conflict do nothing",
          );
          expect(yield* rotate(steady)).toBe(false);
          expect(yield* rotate(steady)).toBe(false);
          expect(yield* fold(steady, PEOPLE, PEOPLE + 1, turns)).toEqual(
            APPLIED,
          );
          expect(yield* visits).toEqual([{ count: PEOPLE * 3 }]);
          expect(yield* folded).toEqual(EVERY_TURN);
          expect(yield* cursors).toEqual([
            { state: JSON.stringify(position(PEOPLE + 1)) },
          ]);
          expect(yield* rotate(steady)).toBe(true);
        }),
      60_000,
    );

    it.effect(
      "counts each event once when smaller pages finish a page that stopped part of the way",
      () =>
        Effect.gen(function* () {
          const steady = yield* foldObject();
          yield* largeProfiles(steady);
          const start = position(PEOPLE);
          const end = position(PEOPLE + 1);
          const inside = { ...start, child: end.parent, offset: 1 };
          const later = { ...event(900, "visit", "zoe"), project_id: 2 };
          yield* rows(
            "insert into projects (id, token, name) values (2, 'phc_b', 'b') on conflict do nothing",
          );
          yield* Effect.flip(
            fold(yield* stopsAfterOnePart(), PEOPLE, PEOPLE + 1, [
              later,
              ...turns,
            ]),
          );
          const page = (
            expected: typeof start,
            next: typeof start,
            records: Parameters<typeof fold>[3],
          ) =>
            foldPageOf(expected, { next, rows: records }, CURSOR_ID).pipe(
              Effect.provide(WebCryptoLayer),
              Effect.flatMap(steady.applyPage),
            );
          expect(yield* page(start, inside, [later])).toEqual(APPLIED);
          const rotated = yield* Effect.replicateEffect(rotate(steady), 4);
          expect(yield* page(inside, end, turns)).toEqual(APPLIED);
          expect(yield* visits).toEqual([{ count: PEOPLE * 3 + 1 }]);
          expect(rotated).toEqual([false, false, false, false]);
          expect(yield* rotate(steady)).toBe(true);
        }),
      60_000,
    );

    it.effect(
      "commits nothing of a project that has a bad row",
      () =>
        Effect.gen(function* () {
          const object = yield* foldObject();
          yield* largeProfiles(object);
          const bad = event(900, "$$heatmap", "ann");
          const page = [...turns, bad];
          const failure = yield* Effect.flip(
            fold(object, PEOPLE, PEOPLE + 1, page),
          );
          expect(failure).toMatchObject({ state: "OH002" });
          expect(yield* visits).toEqual([{ count: PEOPLE }]);
          expect(
            yield* fold(object, PEOPLE, PEOPLE + 1, page, "failing"),
          ).toMatchObject({
            quarantined: [{ projectId: 1, rows: page.length }],
          });
          expect(yield* visits).toEqual([{ count: PEOPLE }]);
        }),
      60_000,
    );

    it.effect(
      "keeps every row when two objects set the same page aside together",
      () =>
        Effect.gen(function* () {
          const objects = yield* Effect.all([foldObject(), foldObject()]);
          yield* largeProfiles(objects[0]);
          const page = [
            ...turns,
            { ...event(900, "visit", "x"), project_id: 9 },
          ];
          yield* Effect.forEach(
            objects,
            (object) => fold(object, PEOPLE, PEOPLE + 1, page, "failing"),
            { concurrency: 2 },
          );
          expect(yield* visits).toEqual([{ count: PEOPLE * 3 }]);
          expect(yield* folded).toEqual(EVERY_TURN);
          expect(
            yield* rows(
              "select project_id, sqlstate from basin_fold_quarantine",
            ),
          ).toEqual([{ project_id: 9, sqlstate: "OH001" }]);
        }),
      60_000,
    );
  },
);
