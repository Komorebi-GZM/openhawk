import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import type { PersonPropertyFilter } from "../server/api/person-filter-schema.ts";
import { passingAll } from "./layer-d1-filters.ts";

const unlimited = () => Effect.void;

const passes = (
  value: unknown,
  operator: NonNullable<PersonPropertyFilter["operator"]>,
  than: string | string[],
) =>
  passingAll([{ key: "size", value: than, operator }])(
    { size: value },
    unlimited,
  );

const NINES = "9".repeat(255);

it.effect.each([
  ["1", "gt", "1e-9999", true],
  ["1e9999", "gt", "1e-9999", true],
  ["-1e9999", "lt", "1e-9999", true],
  ["-1e9999", "lt", "-1e9998", true],
  ["1e-9999", "gt", "0", true],
  ["-1e-9999", "lt", "0", true],
  ["0e9999", "gte", "-0e-9999", true],
  ["0e9999", "gt", "0", false],
  ["1000e-3", "gte", "1.000", true],
  ["1000e-3", "gt", "1.000", false],
  ["0.09e1", "lt", "0.91", true],
  ["12.5", "gt", "1.25e1", false],
  ["12.51", "gt", "1.25e1", true],
  ["-12.51", "gt", "-1.25e1", false],
  [`${NINES}.${NINES}`, "lt", "1e255", true],
  [`0.${"0".repeat(254)}1`, "gte", "1e-255", true],
  ["1", "gt", "x", false],
] as const)("%s is %s %s: %s", ([value, operator, than, expected]) =>
  Effect.gen(function* () {
    expect(yield* passes(value, operator, than)).toBe(expected);
  }),
);

it.effect("compares many people with very small numbers quickly", () =>
  Effect.gen(function* () {
    const filter = passingAll([
      {
        key: "size",
        value: Array.from({ length: 200 }, () => "1e-9999"),
        operator: "lt",
      },
    ]);
    const people = Array.from({ length: 2000 }, (_unused, index) => ({
      size: index + 1,
    }));
    expect(
      yield* Effect.filter(people, (person) => filter(person, unlimited)),
    ).toEqual([]);
  }),
);
