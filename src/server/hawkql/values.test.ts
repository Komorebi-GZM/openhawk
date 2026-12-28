import { describe, expect, it } from "@effect/vitest";

import { rejection, sqlOf } from "./compile/testing.ts";

const where = (condition: string) =>
  `select count() as n from events where ${condition}`;

describe("a query's values", () => {
  it.each([
    [
      where("event = {name}"),
      { name: "clicky-3" },
      where("event = 'clicky-3'"),
    ],
    [
      where("event = {name}"),
      { name: "x' or 1 = 1 -- {filters}" },
      where("event = 'x'' or 1 = 1 -- {filters}'"),
    ],
    [
      where("event = {name}"),
      { name: String.raw`a\' or true` },
      where(String.raw`event = 'a\\'' or true'`),
    ],
    [
      where("toInt(properties.n) = {size}"),
      { size: -5 },
      where("toInt(properties.n) = -5"),
    ],
    [
      where("toFloat(properties.n) > {size}"),
      { size: 1.5 },
      where("toFloat(properties.n) > 1.5"),
    ],
    [
      where("properties.paid = {paid}"),
      { paid: true },
      where("properties.paid = true"),
    ],
    [
      where("event in {names}"),
      { names: ["a", "b"] },
      where("event in ['a', 'b']"),
    ],
    [
      where("event in ({first}, {second})"),
      { first: "a", second: "b" },
      where("event in ('a', 'b')"),
    ],
    [where("event in {names}"), { names: [] }, where("event in []")],
    [
      where("timestamp > now() - interval {days} day"),
      { days: 7 },
      where("timestamp > now() - interval 7 day"),
    ],
    [
      "select event, {nothing} as x from events limit {rows} offset {skip}",
      { nothing: null, rows: 5, skip: 10 },
      "select event, null as x from events limit 5 offset 10",
    ],
    [
      "with e as (select event from events where event = {name}) select event from e",
      { name: "a" },
      "with e as (select event from events where event = 'a') select event from e",
    ],
  ])("fills %s from %o", (query, values, written) => {
    expect(sqlOf(query, { values })).toBe(sqlOf(written));
  });

  it("ignores a value that the query doesn't use", () => {
    const query = where("event = {name}");
    expect(sqlOf(query, { values: { name: "a", spare: { inner: 1 } } })).toBe(
      sqlOf(query, { values: { name: "a" } }),
    );
  });

  it("counts only the values that a query uses towards its length", () => {
    const spare = "x".repeat(40_000);
    expect(
      sqlOf("select '{' as spare, '{' as spare_2", { values: { spare } }),
    ).toBe(sqlOf("select '{' as spare, '{' as spare_2"));
    const quotes = '"'.repeat(40_000);
    expect(sqlOf("select {quotes}", { values: { quotes } })).toBe(
      sqlOf(`select '${quotes}'`),
    );
  });

  it.each([
    ["{missing}", { name: "a" }],
    ["{missing}", {}],
    ["{constructor}", { name: "a" }],
    ["{name.length}", { name: "a" }],
  ])("refuses %s without a value of that name", (placeholder, values) => {
    expect(rejection(where(`event = ${placeholder}`), { values })).toBe(
      "unsupported_syntax",
    );
  });

  it.each([
    [{ inner: 1 }, "unsupported_value"],
    [[["a"]], "unsupported_value"],
    [2 ** 53, "number_out_of_range"],
    ["a\0b", "unsupported_character"],
    ["x".repeat(65_536), "query_too_long"],
  ])("refuses the value %o", (value, code) => {
    expect(rejection(where("event = {value}"), { values: { value } })).toBe(
      code,
    );
  });
});
