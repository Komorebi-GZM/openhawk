import { describe, expect, it } from "@effect/vitest";

import { R2_SQL } from "../engines/r2-sql.ts";
import { printExpr } from "../printer.ts";
import type { CompareOp } from "./compare.ts";
import { compare } from "./compare.ts";
import type { Lowered } from "./types.ts";
import { lowered, ty } from "./types.ts";

// posthog-foss e7c70865 posthog/hogql/printer/clickhouse.py:1079-1260
const na: Lowered = lowered(
  { kind: "columnRef", name: "a" },
  ty("string", true),
);
const nn: Lowered = lowered({ kind: "columnRef", name: "b" }, ty("string"));
const kk: Lowered = lowered({ kind: "constant", value: "k" }, ty("string"));
const nul: Lowered = lowered(
  { kind: "constant", value: null },
  ty("null", true),
);

const cases: [CompareOp, Lowered, Lowered, string][] = [
  ["=", nn, nn, `("b" = "b")`],
  ["=", na, kk, `coalesce(("a" = 'k'), FALSE)`],
  ["=", kk, na, `coalesce(('k' = "a"), FALSE)`],
  ["=", na, na, `("a" IS NOT DISTINCT FROM "a")`],
  ["=", na, nul, `("a" IS NULL)`],
  ["=", nul, nn, `("b" IS NULL)`],
  ["!=", na, kk, `coalesce(("a" != 'k'), TRUE)`],
  ["!=", na, nn, `("a" IS DISTINCT FROM "b")`],
  ["!=", na, nul, `("a" IS NOT NULL)`],
  ["like", na, kk, `coalesce(("a" LIKE 'k'), FALSE)`],
  [
    "like",
    na,
    na,
    `coalesce(("a" LIKE "a"), (("a" IS NULL) AND ("a" IS NULL)))`,
  ],
  ["not like", na, kk, `coalesce(("a" NOT LIKE 'k'), TRUE)`],
  [
    "not like",
    na,
    nn,
    `coalesce(("a" NOT LIKE "b"), (("a" IS NOT NULL) OR ("b" IS NOT NULL)))`,
  ],
  ["ilike", na, nul, `("a" IS NULL)`],
  ["<", na, kk, `coalesce(("a" < 'k'), FALSE)`],
  [">=", nn, nn, `("b" >= "b")`],
  [">", na, nul, "FALSE"],
  ["<=", nul, nul, "FALSE"],
  ["=", nul, nul, "(NULL IS NULL)"],
];

describe("HogQL comparison null semantics", () => {
  it.each(cases)("%s with %j, %j", (op, left, right, expected) => {
    expect(printExpr(compare(op, left, right), R2_SQL)).toBe(expected);
  });
});
