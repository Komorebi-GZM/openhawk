import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { event, pages, resetFold } from "../testing/fold-pages.ts";

const creators = Effect.gen(function* readCreators() {
  const sql = yield* PgClient.PgClient;
  return yield* sql<{
    readonly distinct_id: string;
    readonly creator: string | null;
    readonly plan: string | null;
  }>`
    select d.distinct_id, p.properties->>'$creator_event_uuid' as creator,
      p.properties->>'plan' as plan
    from person_distinct_ids d join persons p on p.id = d.person_id
    order by d.distinct_id`;
});

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "$creator_event_uuid",
  (it) => {
    it.effect(
      "is the creating event's uuid whatever that event sets, sets once or unsets",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          const set = event(1, "click", "a", {
            $set: { $creator_event_uuid: "x", plan: "paid" },
          });
          const setOnce = event(2, "click", "b", {
            $set_once: { $creator_event_uuid: "y", plan: "free" },
          });
          const unset = event(3, "click", "c", {
            $set: { plan: "trial" },
            $unset: ["$creator_event_uuid"],
          });
          expect(yield* commit([set, setOnce, unset])).toBe(true);
          expect(yield* creators).toEqual([
            { distinct_id: "a", creator: set.uuid, plan: "paid" },
            { distinct_id: "b", creator: setOnce.uuid, plan: "free" },
            { distinct_id: "c", creator: unset.uuid, plan: "trial" },
          ]);
        }),
    );

    it.effect(
      "is protected in the creating page only: a later event may set or unset it, as in PostHog",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          const first = event(1, "click", "a", { $set: { plan: "paid" } });
          const other = event(2, "click", "b", { $set: { plan: "free" } });
          expect(yield* commit([first, other])).toBe(true);
          expect(
            yield* commit([
              event(3, "$set", "a", { $set: { $creator_event_uuid: "x" } }),
              event(4, "$set", "b", { $unset: ["$creator_event_uuid"] }),
            ]),
          ).toBe(true);
          expect(yield* creators).toEqual([
            { distinct_id: "a", creator: "x", plan: "paid" },
            { distinct_id: "b", creator: null, plan: "free" },
          ]);
        }),
    );

    it.effect(
      "keeps the creating event's uuid when that event's page also edits the person",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          const first = event(1, "click", "a", {
            $set: { $creator_event_uuid: "x" },
          });
          expect(
            yield* commit([
              first,
              event(2, "$set", "a", { $set: { plan: "paid" } }),
            ]),
          ).toBe(true);
          expect(yield* creators).toEqual([
            { distinct_id: "a", creator: first.uuid, plan: "paid" },
          ]);
        }),
    );
  },
);
