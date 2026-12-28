import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { runOnStandIn, STAND_IN_PROJECT } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const record = (index: number, event: string): StreamRecord => ({
  project_id: STAND_IN_PROJECT,
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event,
  distinct_id: "d1",
  properties: "{}",
  timestamp: "2026-12-15T11:00:00.000000Z",
  received_at: "2026-12-15T11:00:00.000000Z",
  kind: "event",
  session_id: null,
  request_index: 0,
});

const EVENTS = [
  record(1, "action_a"),
  record(2, "Action_b"),
  record(3, "other"),
];

const bits = (rows: readonly (readonly unknown[])[]) =>
  rows.map((row) =>
    row.map((cell) => (typeof cell === "boolean" ? Number(cell) : cell)),
  );

const rowsOf = (query: string, records: readonly StreamRecord[] = []) =>
  runOnStandIn(query, records).pipe(Effect.map(({ rows }) => bits(rows)));

const NULL_EQUALITY = [
  ["null", "=~", "'2'", 0],
  ["'2'", "=~", "null", 0],
  ["'3'", "=~", "'4'", 0],
  ["'3'", "=~", "'3'", 1],
  ["null", "=~", "null", 1],
  ["null", "!~", "'2'", 1],
  ["'2'", "!~", "null", 1],
  ["'3'", "!~", "'4'", 1],
  ["'3'", "!~", "'3'", 0],
  ["null", "!~", "null", 0],
  ["null", "=~*", "'2'", 0],
  ["'2'", "=~*", "null", 0],
  ["'3'", "=~*", "'4'", 0],
  ["'3'", "=~*", "'3'", 1],
  ["null", "=~*", "null", 1],
  ["null", "!~*", "'2'", 1],
  ["'2'", "!~*", "null", 1],
  ["'3'", "!~*", "'4'", 1],
  ["'3'", "!~*", "'3'", 0],
  ["null", "!~*", "null", 0],
] as const;

const FORMS = NULL_EQUALITY.flatMap(([left, op, right, expected]) =>
  [
    `select ${left} ${op} ${right}`,
    `select a ${op} b from (select ${left} as a, ${right} as b)`,
    `select ${left} ${op} b from (select ${right} as b)`,
    `select a ${op} ${right} from (select ${left} as a)`,
  ].map((query) => [query, expected] as const),
);

describe("regex operators and match()", () => {
  it.effect("match PostHog's test_regex_functions", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT 'kala' ~ '.*', 'kala' =~ '.*', 'kala' !~ '.*', 'kala' =~ 'a', 'kala' !~ 'a', 'kala' =~ 'A', 'kala' !~ 'A', 'kala' ~* 'A', 'kala' =~* 'A', 'kala' !~* 'A'",
      );
      expect(rows).toEqual([[1, 1, 0, 1, 0, 0, 1, 1, 1, 0]]);
    }),
  );

  it.effect.each(FORMS)("%s is %s", ([query, expected]) =>
    Effect.gen(function* test() {
      expect(yield* rowsOf(query)).toEqual([[expected]]);
    }),
  );

  it.effect.each([
    ["=~", ["action_a"]],
    ["=~*", ["Action_b", "action_a"]],
    ["!~", ["Action_b", "other"]],
    ["!~*", ["other"]],
  ] as const)("event %s '^action' filters events", ([op, expected]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT event FROM events WHERE event ${op} '^action' ORDER BY event`,
        EVENTS,
      );
      expect(rows.map(([event]) => event)).toEqual(expected);
    }),
  );

  it.effect.each([
    [String.raw`\\d`, "order 42", "order"],
    [String.raw`^\\w+$`, "order_42", "order 42"],
    [String.raw`a\\sb`, "a b", "a_b"],
    [String.raw`\\bcat\\b`, "a cat sat", "concatenate"],
  ] as const)("%s matches %j but not %j", ([pattern, inside, outside]) =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        `SELECT event FROM events WHERE match(event, '${pattern}')`,
        [record(1, inside), record(2, outside)],
      );
      expect(rows).toEqual([[inside]]);
    }),
  );

  it.effect("match() is the =~ operator as a function", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        "SELECT match('kala', '.*'), match('kala', 'a'), match('kala', 'A'), match(NULL, 'a')",
      );
      expect(rows).toEqual([[1, 1, 0, null]]);
    }),
  );
});

describe("backslashes in text and property names", () => {
  it.effect("matches a Windows path written as literal text", () =>
    Effect.gen(function* test() {
      const rows = yield* rowsOf(
        String.raw`SELECT event FROM events WHERE event =~ 'C:\\\\src\\\\demo\\.ts'`,
        [
          record(1, String.raw`C:\src\demo.ts`),
          record(2, String.raw`C:\src\demo_ts`),
          record(3, "C: src demo.ts"),
        ],
      );
      expect(rows).toEqual([[String.raw`C:\src\demo.ts`]]);
    }),
  );

  it.effect.each([String.raw`a\b`, 'a"b', "a\tb", "a'b", String.raw`a\"b`])(
    "reads the property named %j",
    (name) =>
      Effect.gen(function* test() {
        const written = name
          .replaceAll("\\", String.raw`\\`)
          .replaceAll("'", String.raw`\'`);
        const rows = yield* rowsOf(
          `SELECT properties['${written}'] FROM events`,
          [
            {
              ...record(1, "example"),
              properties: JSON.stringify({ [name]: "found", ab: "wrong" }),
            },
          ],
        );
        expect(rows).toEqual([["found"]]);
      }),
  );
});
