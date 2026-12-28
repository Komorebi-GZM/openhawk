import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { event, pages, resetFold } from "../testing/fold-pages.ts";

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "openhawk_fold_page personless drop",
  (it) => {
    it.effect(
      "drops personless $identify, $create_alias, $merge_dangerously and $groupidentify with no receipt; a later copy without the flag and a string flag still apply",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          expect(
            yield* commit([
              event(1, "visit", "pi-anon", { $process_person_profile: false }),
              event(2, "$identify", "pi-user", {
                $process_person_profile: false,
                $anon_distinct_id: "pi-anon",
                $set: { name: "Nobody" },
              }),
            ]),
          ).toBe(true);
          expect(
            yield* sql`select count(*)::int as total from persons`,
          ).toEqual([{ total: 0 }]);
          expect(
            yield* sql`select count(*)::int as total from person_distinct_ids`,
          ).toEqual([{ total: 0 }]);
          expect(
            yield* sql`select event, count::int from event_counts order by event`,
          ).toEqual([{ event: "visit", count: 1 }]);
          expect(
            yield* sql`select event from basin_receipts order by event`,
          ).toEqual([{ event: "visit" }]);

          expect(
            yield* commit([
              event(3, "visit", "pi-anon"),
              event(4, "visit", "pi-user"),
              event(5, "$identify", "pi-user", {
                $process_person_profile: false,
                $anon_distinct_id: "pi-anon",
              }),
            ]),
          ).toBe(true);
          expect(
            yield* sql`select count(distinct person_id)::int as total from person_distinct_ids`,
          ).toEqual([{ total: 2 }]);
          expect(
            yield* commit([
              event(6, "$identify", "pi-user", {
                $process_person_profile: "false",
                $anon_distinct_id: "pi-anon",
              }),
            ]),
          ).toBe(true);
          expect(
            yield* sql`select count(distinct person_id)::int as total from person_distinct_ids`,
          ).toEqual([{ total: 1 }]);
          expect(
            yield* sql`select event, count::int from event_counts order by event`,
          ).toEqual([
            { event: "$identify", count: 1 },
            { event: "visit", count: 3 },
          ]);

          expect(
            yield* commit([
              event(7, "$create_alias", "pi-user", {
                $process_person_profile: false,
                alias: "z-alias",
              }),
              event(8, "$merge_dangerously", "pi-user", {
                $process_person_profile: false,
                alias: "w-alias",
              }),
              event(9, "$groupidentify", "pi-user", {
                $process_person_profile: false,
                $group_type: "org",
                $group_key: "o1",
                $group_set: { seats: 1 },
              }),
            ]),
          ).toBe(true);
          expect(
            yield* sql`select count(*)::int as total from group_type_mappings`,
          ).toEqual([{ total: 0 }]);
          expect(
            yield* sql`select distinct_id from person_distinct_ids order by distinct_id`,
          ).toEqual([{ distinct_id: "pi-anon" }, { distinct_id: "pi-user" }]);
          expect(
            yield* commit([
              event(2, "$identify", "r-user", { $anon_distinct_id: "r-anon" }),
            ]),
          ).toBe(true);
          expect(
            yield* sql`select count(distinct ids.person_id)::int as total from person_distinct_ids ids
              where ids.distinct_id in ('r-user', 'r-anon')`,
          ).toEqual([{ total: 1 }]);
          expect(
            yield* sql`select event, count(*)::int as total from basin_receipts group by event order by event`,
          ).toEqual([
            { event: "$identify", total: 2 },
            { event: "visit", total: 3 },
          ]);
          expect(
            yield* sql`select event, count::int from event_counts order by event`,
          ).toEqual([
            { event: "$identify", count: 2 },
            { event: "visit", count: 3 },
          ]);
        }),
    );
  },
);
