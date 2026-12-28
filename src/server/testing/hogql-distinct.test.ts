import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const RECORDS = [
  record(1, { plan: "pro" }, { event: "a" }),
  record(2, { plan: "pro" }, { event: "b" }),
  record(3, { plan: "pro" }, { event: "a" }),
  record(4, {}, { event: "a" }),
];

describe("SELECT DISTINCT keeps one of each row", () => {
  it.effect.each([
    ["SELECT DISTINCT event FROM events ORDER BY event DESC", [["b"], ["a"]]],
    [
      "SELECT DISTINCT event, properties.plan AS plan FROM events ORDER BY event, plan",
      [
        ["a", "pro"],
        ["a", null],
        ["b", "pro"],
      ],
    ],
    [
      "SELECT DISTINCT 2 AS two, event FROM events ORDER BY event",
      [
        [2, "a"],
        [2, "b"],
      ],
    ],
    ["SELECT count() FROM (SELECT DISTINCT event FROM events)", [[2]]],
  ] as const)("%s", ([query, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(query, RECORDS);
      expect(rows).toEqual(expected);
    }),
  );
});
