import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { compiled } from "../hawkql/compile/testing.ts";
import { record, values } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const list = (...items: readonly (string | number | boolean)[]) =>
  JSON.stringify(items);

const EVENTS = [
  record(1, { size: 2 }, { event: "b" }),
  record(2, { size: 3 }, { event: "a" }),
  record(3, {}, { event: "b" }),
];

describe("arrays collected from rows give ClickHouse 26.9's answers", () => {
  it.effect.each([
    ["arraySort(groupArray(event))", list("a", "b", "b")],
    ["arraySort(groupUniqArray(event))", list("a", "b")],
    ["arraySort(groupArray(toInt(properties.size)))", list(2, 3)],
    ["arraySort(groupArrayIf(event, event != 'a'))", list("b", "b")],
    ["groupUniqArrayIf(event, event != 'a')", list("b")],
    ["groupArrayIf(event, event = 'none')", list()],
    ["length(groupArray(2)(event))", 2],
    ["length(groupArray(9)(event))", 3],
    ["length(groupArray(toInt(properties.size)))", 2],
    ["length(groupArrayIf(event, event = 'none'))", 0],
    ["empty(groupArrayIf(event, event = 'none'))", true],
    ["notEmpty(groupArray(event))", true],
    ["has(groupArray(event), 'a')", true],
    ["has(groupArray(event), 'z')", false],
    ["has(groupArrayIf(event, event = 'none'), 'a')", false],
    ["has(groupArray(toInt(properties.size)), 3)", true],
    ["arrayStringConcat(arraySort(groupArray(event)), '-')", "a-b-b"],
    ["arraySort(groupArray(event))[1]", "a"],
    ["groupArrayIf(event, event = 'none')[1]", ""],
    ["groupArrayIf(toInt(properties.size), event = 'none')[1]", 0],
  ] as const)("%s", ([call, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        `SELECT ${call} FROM events`,
        EVENTS,
      );
      expect(rows).toEqual([[expected]]);
    }),
  );

  it.effect("collects one array per group", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "SELECT event, length(ids) FROM (SELECT event, groupArray(uuid) AS ids FROM events GROUP BY event) ORDER BY event",
        EVENTS,
      );
      expect(rows).toEqual([
        ["a", 1],
        ["b", 2],
      ]);
    }),
  );
});

describe("arrays with nothing in them give ClickHouse 26.9's answers", () => {
  it.effect.each([
    [
      "SELECT count() FROM events WHERE 0 IN (SELECT indexOf(groupArray(event), NULL) FROM events WHERE event = 'none')",
      [3],
    ],
    [
      "SELECT has(groupArray(event), NULL), indexOf(groupArray(event), NULL) FROM events",
      [false, 0],
    ],
    ["SELECT has([], max(event)) FROM events WHERE event = 'none'", [false]],
    [
      "SELECT length(b.x), empty(b.x), has(b.x, 'a'), b.x[1], b.x FROM (SELECT 1 AS k) AS a LEFT JOIN (SELECT 2 AS k, groupArray(event) AS x FROM events) AS b ON a.k = b.k",
      [0, true, false, "", list()],
    ],
  ] as const)("%s", ([query, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(query, EVENTS);
      expect(rows).toEqual([expected]);
    }),
  );
});

describe("arrays only read their own project", () => {
  const foreign = EVENTS.map((event, at) => ({
    ...event,
    uuid: `00000000-0000-4000-8000-00000000090${at}`,
    project_id: event.project_id + 1,
    event: "foreign",
    distinct_id: "foreign",
  }));

  it.effect.each([
    ["SELECT arraySort(groupArray(event)) FROM events", list("a", "b", "b")],
    ["SELECT arraySort(groupUniqArray(event)) FROM events", list("a", "b")],
    ["SELECT groupArrayIf(event, distinct_id = 'foreign') FROM events", list()],
    [
      "SELECT length(groupArray(e.event)) FROM events AS e JOIN events AS f ON e.uuid = f.uuid",
      3,
    ],
    [
      "SELECT has((SELECT groupArray(event) FROM events), 'foreign') FROM events LIMIT 1",
      false,
    ],
    [
      "WITH names AS (SELECT groupUniqArray(event) AS all FROM events) SELECT has(all, 'foreign') FROM names",
      false,
    ],
  ] as const)("%s", ([query, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(query, [...EVENTS, ...foreign]);
      expect(rows).toEqual([[expected]]);
    }),
  );
});

describe("array functions give ClickHouse 26.9's answers", () => {
  it.effect.each([
    ["splitByChar(',', x)", "a,,b,", list("a", "", "b", "")],
    ["splitByChar(',', x)", "", list("")],
    ["splitByChar(',', x)", undefined, list("")],
    ["splitByChar('/', x)[2]", "/docs/a", "docs"],
    ["splitByChar(',', x)[5]", "a", ""],
    ["splitByChar(',', x)[-1]", "a,b", "b"],
    ["splitByChar(',', x)[-9]", "a,b", ""],
    ["arrayElement(splitByChar(',', x), 2)", "a,b", "b"],
    ["length(splitByChar(',', x))", "a,b", 2],
    ["arraySort(splitByChar(',', x))", "b,a,B,é", list("B", "a", "b", "é")],
    ["arrayReverseSort(splitByChar(',', x))", "1,3,2", list("3", "2", "1")],
    ["arrayDistinct(splitByChar(',', x))", "b,a,b,c", list("b", "a", "c")],
    ["arraySlice(splitByChar(',', x), 2, 2)", "1,2,3,4", list("2", "3")],
    ["arraySlice(splitByChar(',', x), 3, 9)", "1,2,3,4", list("3", "4")],
    ["indexOf(splitByChar(',', x), 'b')", "a,b", 2],
    ["indexOf(splitByChar(',', x), 'z')", "a,b", 0],
    ["arrayStringConcat(splitByChar(',', x))", "a,b", "ab"],
    ["arrayStringConcat(splitByChar(',', x), ';')", "a,,b", "a;;b"],
    ["has(['a', 'b'], x)", "b", true],
    ["has(['a', 'b'], x)", "c", false],
    ["has(['a', 'b'], x)", undefined, false],
    ["has([1, 2.5], 1)", "x", true],
    ["arrayStringConcat([1, 2], '-')", "x", "1-2"],
    ["length([])", "x", 0],
    ["has([], 'a')", "x", false],
  ] as const)("%s of %j is %j", ([call, x, expected]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        `SELECT ${call} FROM (SELECT properties.x AS x FROM events)`,
        values("x", [x]),
      );
      expect(rows).toEqual([[expected]]);
    }),
  );
});

describe("arrays are refused where HawkQL can't match ClickHouse", () => {
  it("says that ['a', NULL] may hold a null", () => {
    expect(() => compiled("SELECT ['a', NULL] FROM events")).toThrow(
      "An array can't hold values that may be null.",
    );
  });

  it.each([
    ["groupArray(groupArray(event))", "syntax_error"],
    ["groupArray(splitByChar(',', event))", "type_mismatch"],
    ["groupArray(properties)", "type_mismatch"],
    ["groupArray(0)(event)", "unsupported_syntax"],
    ["groupArray(1, 2)(event)", "wrong_arity"],
    ["has(groupArray(event), 1)", "type_mismatch"],
    ["has(event, 'a')", "type_mismatch"],
    ["toString(groupArray(event))", "type_mismatch"],
    ["concat(groupArray(event), 'a')", "type_mismatch"],
    ["lower(groupArray(event))", "type_mismatch"],
    ["groupArray(event) = 'a'", "type_mismatch"],
    ["groupArray(event) = groupArray(event)", "type_mismatch"],
    ["groupArray(event) + 1", "type_mismatch"],
    ["min(splitByChar(',', event))", "type_mismatch"],
    ["uniq(splitByChar(',', event))", "type_mismatch"],
    ["splitByChar('ab', event)", "unsupported_syntax"],
    ["splitByChar('é', event)", "unsupported_syntax"],
    ["splitByChar(event, event)", "unsupported_syntax"],
    ["arraySlice(splitByChar(',', event), -2, 1)", "unsupported_syntax"],
    ["[1, 'a']", "type_mismatch"],
    ["[properties.a]", "type_mismatch"],
    ["[event][0]", "type_mismatch"],
    ["arrayElement(groupArray(event), 0)", "type_mismatch"],
    ["splitByChar(',', NULL)", "type_mismatch"],
    ["if([1], 1, 2)", "type_mismatch"],
    ["multiIf(event = 'a', 1, [1], 2, 3)", "type_mismatch"],
    ["CAST([1] AS Int)", "type_mismatch"],
    ["1 IN (SELECT groupArray(event) FROM events)", "type_mismatch"],
    ["groupArray(event) OVER (ORDER BY timestamp)", "unsupported_syntax"],
  ])("%s", (call, code) => {
    expect(() => compiled(`SELECT ${call} FROM events`)).toThrow(
      expect.objectContaining({ code }),
    );
  });
});
