import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { rejection } from "../hawkql/compile/testing.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const NAMES = ["constructor", "toString", "valueOf", "__proto__"];

const EVENTS = [
  record(
    1,
    {},
    {
      properties: JSON.stringify(
        Object.fromEntries(NAMES.map((name) => [name, `${name}!`])),
      ),
    },
  ),
];

describe("names every JavaScript object has", () => {
  it.effect.each(NAMES)("reads a property called %s", (name) =>
    Effect.gen(function* () {
      const query = `select properties.${name}, properties['${name}'] from events`;
      const expected = [[`${name}!`, `${name}!`]];
      expect((yield* runOnStandIn(query, EVENTS)).rows).toEqual(expected);
      expect((yield* runInMemory(query, EVENTS)).rows).toEqual(expected);
    }),
  );

  it.each([
    "timestamp > now() - constructor(1)",
    "timestamp > now() - valueOf(1)",
    "cast(event as constructor) = 'a'",
    "constructor(event) = 'a'",
    "event = {constructor}",
  ])("refuses where %s", (test) => {
    expect(rejection(`select count() from events where ${test}`)).toBeTypeOf(
      "string",
    );
  });
});
