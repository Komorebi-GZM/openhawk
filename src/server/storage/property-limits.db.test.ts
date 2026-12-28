import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { event, pages, resetFold } from "../testing/fold-pages.ts";

const update = (index: number, props: object) => [
  event(index, "$set", "actor", { $set: props }),
  event(index + 1, "$groupidentify", "actor", {
    $group_type: "org",
    $group_key: "company",
    $group_set: props,
  }),
];

layer(Layer.merge(adminLayer, WebCryptoLayer), { excludeTestServices: true })(
  "fold property budgets",
  (it) => {
    it.effect(
      "keeps prior group and person properties and commits subsequent pages",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient;
          yield* resetFold(sql);
          const commit = pages(sql);
          const pad = "a".repeat(560_000);
          expect(
            yield* commit(update(1, { first: pad, plan: "original" })),
          ).toBe(true);
          expect(
            yield* commit(update(3, { second: pad, plan: "oversized" })),
          ).toBe(true);
          expect(yield* commit(update(5, { later: "yes" }))).toBe(true);
          const rows =
            yield* sql`select length(props->>'first') as size,props->>'plan' as plan,props?'second' as added,props->>'later' as later
         from (select properties as props from persons union all select group_properties from groups) q`;
          const expected = {
            size: pad.length,
            plan: "original",
            added: false,
            later: "yes",
          };
          expect(rows).toEqual([expected, expected]);
        }),
    );
  },
);
