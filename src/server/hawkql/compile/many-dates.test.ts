import { expect, it } from "vitest";

import type { Expr } from "../ast.ts";
import { parse } from "../parser.ts";
import { MOST_ONCE } from "./expanded.ts";
import { EMPTY_LAYOUT } from "./index.ts";
import { readProperty } from "./properties.ts";
import { lowerStatement } from "./statement.ts";
import { ENV, rejection } from "./testing.ts";

const NAMES = Array.from(
  { length: MOST_ONCE + 1 },
  (_unused, index) => `d${index}`,
);
const env = {
  ...ENV,
  layout: {
    ...EMPTY_LAYOUT,
    propertyTypes: new Map(NAMES.map((name) => [name, "DateTime"] as const)),
  },
};

it("builds the reading of a date once, however often a query names it", () => {
  const { state } = lowerStatement(parse("select 1"), env);
  const source: Expr = {
    kind: "columnRef",
    relation: "t1",
    name: "properties",
  };
  const relation = {
    name: "events",
    alias: "t1",
    columns: [],
    nullFill: false,
  };
  const read = (name: string) =>
    readProperty(state, relation, source, [name], true).sql;
  expect(read("d0")).toBe(read("d0"));
  expect(read("d1")).not.toBe(read("d0"));
  for (const name of NAMES.slice(0, MOST_ONCE)) {
    read(name);
  }
  expect(() => read(`d${MOST_ONCE}`)).toThrow(/too much SQL/u);
});

it("refuses a query with thousands of dates", () => {
  const dates = Array.from(
    { length: 4000 },
    (_unused, index) => `properties.d${index % 44}`,
  );
  expect(rejection(`select ${dates.join(", ")} from events`, env)).toBe(
    "too_complex",
  );
});
