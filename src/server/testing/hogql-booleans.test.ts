import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { rejection } from "../hawkql/compile/testing.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { values } from "./hogql-values.ts";
import { openStandIn, runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const SENT = [true, "true", false, "false", "TRUE", "1", 1, "pro", undefined];
const EVENTS = values("x", SENT);

const ENGINES = [
  ["R2 SQL's stand-in", runOnStandIn],
  ["DuckDB", runInMemory],
] as const;

describe.each(ENGINES)(
  "a property beside true or false on %s",
  (_name, run) => {
    it.effect.each([
      ["properties.x = true", [true, "true"]],
      ["true = properties.x", [true, "true"]],
      ["properties.x = false", [false, "false"]],
      [
        "properties.x != true",
        [false, "false", "TRUE", "1", 1, "pro", undefined],
      ],
      ["properties.x > false", [true, "true"]],
      ["properties.x in (true)", [true, "true"]],
      ["properties.x in (true, false)", [true, "true", false, "false"]],
      [
        "properties.x not in (true)",
        [false, "false", "TRUE", "1", 1, "pro", undefined],
      ],
      ["properties.x = (event = 'example')", [true, "true"]],
      ["case properties.x when false then 1 else 0 end = 1", [false, "false"]],
      [
        "uuid in (select id from (select uuid as id, properties.x as x from events) where x = true)",
        [true, "true"],
      ],
    ] as const)("%s", ([condition, expected]) =>
      Effect.gen(function* test() {
        const { rows } = yield* run(
          `select distinct_id from events where ${condition} order by distinct_id`,
          EVENTS,
        );
        expect(
          rows.map(([id]) => SENT[Number(String(id).slice(1)) - 1]),
        ).toEqual(expected);
      }),
    );
  },
);

it.effect("a UNION ALL of properties can be read as true or false", () =>
  Effect.gen(function* test() {
    const { rows } = yield* runInMemory(
      "select countIf(x = true), countIf(x = false) from (select properties.x as x from events union all select properties.x from events)",
      EVENTS,
    );
    expect(rows).toEqual([[4, 4]]);
  }),
);

describe("text beside true or false", () => {
  it.each([
    "event = true",
    "true != event",
    "event in ('example', true)",
    "properties.x in ('pro', true)",
    "properties.x like true",
    "lower(properties.x) = false",
    "event",
    "not event",
    "properties.x",
    "not properties.x",
    "properties.x = true or properties.y",
    "case true when event then 1 else 0 end = 1",
    "properties = true",
    "properties",
    "uuid in (select id from (select uuid as id, properties.x as x from events union all select uuid as id, event as x from events) where x = true)",
  ])("%s is refused", (condition) => {
    expect(rejection(`select count() from events where ${condition}`)).toBe(
      "type_mismatch",
    );
  });

  it.effect.each(['"x" = TRUE', '"x" IN (TRUE)', 'lower("x") != FALSE'])(
    "%s fails on R2 SQL's stand-in, as on R2 SQL",
    (condition) =>
      Effect.gen(function* test() {
        const { query } = openStandIn(EVENTS);
        const answer = yield* Effect.exit(
          query.run(
            `SELECT ${condition} AS "c0" FROM (SELECT 'true' AS "x") AS "t"`,
          ),
        );
        expect(String(answer)).toContain("Utf8 = Boolean");
      }),
  );
});
