import { PgClient } from "@effect/sql-pg";
import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { adminLayer } from "../../server/testing/admin-database.ts";
import { memberBytes } from "./jsonb-size.ts";

layer(adminLayer, { excludeTestServices: true })("property sizes", (it) => {
  it.effect("sizes a property the same on D1 and Postgres", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      const members: readonly (readonly [string, unknown])[] = [
        ["text", "x"],
        ["clé", "日本"],
        ["none", null],
        ["yes", true],
        ["", ""],
        ["one", 1],
        ["ratio", 12.5],
        ["big", 1e300],
        ["small", 1e-300],
        ["zero", 0],
        ["empty", {}],
        ["bare", []],
        ["list", [1, "x", [], {}]],
        ["deep", { more: { less: -1.5 }, size: 1, kind: "x" }],
      ];
      const sizes = yield* sql<{ bytes: number }>`
          select openhawk_member_bytes(m.value ->> 0, m.value -> 1) as bytes
          from jsonb_array_elements(${JSON.stringify(members)}::jsonb)
            with ordinality m order by m.ordinality`;
      expect(members.map(([key, value]) => memberBytes(key, value))).toEqual(
        sizes.map(({ bytes }) => bytes),
      );
    }),
  );
});
