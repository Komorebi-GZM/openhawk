import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { UnreadablePattern } from "../db/failure.ts";
import type { PersonPropertyFilter } from "../server/api/person-filter-schema.ts";
import { onEachDatabase } from "../server/testing/databases.ts";
import { seedPerson } from "../server/testing/persons.ts";
import { addProject } from "../server/testing/projects.ts";
import { Persons } from "./persons.ts";

const UNSET = { missing: {}, null: { value: null } };
const SET = {
  empty: { value: "" },
  pro: { value: "Pro" },
  accent: { value: "PROÉ" },
  true: { value: true },
  textTrue: { value: "true" },
  one: { value: 1 },
  textOne: { value: "1" },
  textDecimal: { value: " 1.0 " },
  half: { value: -0.5 },
  huge: { value: 1e21 },
  tiny: { value: 1e-7 },
  digits: { value: "9007199254740993" },
  list: { value: ["Pro", 1] },
  object: { value: { long: "x", key: 1 } },
  lines: { value: "one\ntwo" },
  plan: { value: "the pro plan" },
  prosumer: { value: "the prosumer plan" },
  path: { value: String.raw`x\beta` },
  folder: { value: String.raw`C:\Users` },
  folderEnd: { value: "C:\\Users\\" },
  wide: { value: "\u00D1\u00A0\u0665" },
  wideSpace: { value: "\u300035" },
  tabbed: { value: "\t\v35\r\n" },
};
const PEOPLE = Object.entries({ ...UNSET, ...SET });
const EVERY_NAME = PEOPLE.map(([name]) => name);
const SET_NAMES = Object.keys(SET);

type Filter = Pick<PersonPropertyFilter, "operator" | "value">;

const CASES: readonly (readonly [
  NonNullable<Filter["operator"]> | null,
  NonNullable<Filter["value"]> | null,
  readonly string[],
])[] = [
  ["is_set", null, SET_NAMES],
  ["exact", "Pro", ["pro"]],
  [null, ["Pro", "true"], ["pro", "true", "textTrue"]],
  ["exact", true, ["true", "textTrue"]],
  ["exact", 1, ["one", "textOne"]],
  ["exact", "", ["empty"]],
  ["exact", [], []],
  ["exact", null, []],
  ["exact", '["Pro", 1]', ["list"]],
  ["exact", '{"key": 1, "long": "x"}', ["object"]],
  ["exact", "1000000000000000000000", ["huge"]],
  ["exact", "0.0000001", ["tiny"]],
  ["icontains", "pro", ["pro", "accent", "list", "plan", "prosumer"]],
  ["icontains", "roé", ["accent"]],
  [
    "icontains",
    "R_",
    [
      "pro",
      "accent",
      "true",
      "textTrue",
      "list",
      "plan",
      "prosumer",
      "folder",
      "folderEnd",
    ],
  ],
  ["icontains", ["wo", '"key": 1'], ["lines", "object"]],
  ["icontains", "", SET_NAMES],
  ["starts_with", "PR", ["pro", "accent"]],
  ["ends_with", "É", ["accent"]],
  ["ends_with", "r%é", ["accent"]],
  ["icontains", String.raw`c:\users`, ["folder", "folderEnd"]],
  ["starts_with", "C:\\", ["folder", "folderEnd"]],
  ["ends_with", "s\\", ["folderEnd"]],
  ["ends_with", String.raw`r\_`, []],
  ["regex", "^P.o$", ["pro"]],
  ["regex", "one.two$", ["lines"]],
  ["regex", String.raw`\bpro\b`, ["plan"]],
  ["regex", String.raw`pro\B`, ["prosumer"]],
  ["regex", String.raw`\bPRO\b`, ["accent"]],
  ["regex", String.raw`É\b`, []],
  ["regex", String.raw`É\B`, ["accent"]],
  ["regex", String.raw`^\B$`, ["empty"]],
  ["regex", String.raw`[x]\\beta`, ["path"]],
  ["regex", String.raw`[\\]beta\b`, ["path"]],
  ["regex", "^(?:Pro|true)$", ["pro", "true", "textTrue"]],
  ["regex", String.raw`^\W\S\D$`, ["wide"]],
  ["regex", String.raw`^[\W][\S][\D]$`, ["wide"]],
  ["regex", String.raw`^[^\w\s]{3}$`, ["wide"]],
  ["regex", String.raw`^[\s\S][\d\D][\w\W]$`, ["pro", "wide", "wideSpace"]],
  ["regex", String.raw`^\s[\s\v]\d\w\s+$`, ["tabbed"]],
  [
    "gt",
    0,
    ["one", "textOne", "textDecimal", "huge", "tiny", "digits", "tabbed"],
  ],
  ["gt", "9007199254740992", ["huge", "digits"]],
  ["gte", "1e0", ["one", "textOne", "textDecimal", "huge", "digits", "tabbed"]],
  ["lt", "\u30001", []],
  ["lt", 0, ["half"]],
  ["lte", "-.5", ["half"]],
  ["lt", "abc", []],
  ["between", ["-0.5", "1"], ["half", "one", "textOne", "textDecimal", "tiny"]],
  ["between", [2, 1e21], ["huge", "digits", "tabbed"]],
];

const OPPOSITE: Partial<
  Record<NonNullable<Filter["operator"]>, NonNullable<Filter["operator"]>>
> = {
  is_set: "is_not_set",
  exact: "is_not",
  icontains: "not_icontains",
  starts_with: "not_starts_with",
  ends_with: "not_ends_with",
  regex: "not_regex",
  between: "not_between",
};

const KEYS = ["value", "$v.x", 'a"b', "", "0", "constructor", "é"];

const found = (properties: readonly PersonPropertyFilter[]) =>
  Effect.gen(function* () {
    const persons = yield* Persons;
    const filter = {
      distinctId: undefined,
      email: undefined,
      search: undefined,
      properties,
    };
    const rows = yield* persons.page(1, { ...filter, limit: 100, offset: 0 });
    expect(yield* persons.count(1, filter)).toBe(rows.length);
    return rows.flatMap(({ distinctIds }) => distinctIds).toSorted();
  });

const matching = (value: string) =>
  found([{ key: "value", operator: "regex", value }]);

onEachDatabase("Person property filters", (it) => {
  it.effect("compare every kind of JSON value as Postgres text", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      for (const [index, [name, properties]] of PEOPLE.entries()) {
        yield* seedPerson(index + 1, { properties, ids: [name] });
      }
      for (const [operator, value, names] of CASES) {
        const filter = { key: "value", operator, value };
        expect(yield* found([filter]), JSON.stringify(filter)).toEqual(
          names.toSorted(),
        );
        const opposite = OPPOSITE[operator ?? "exact"];
        if (opposite !== undefined) {
          const negated = { ...filter, operator: opposite };
          expect(yield* found([negated]), JSON.stringify(negated)).toEqual(
            EVERY_NAME.filter((name) => !names.includes(name)).toSorted(),
          );
        }
      }
    }),
  );

  it.effect("read any key literally, and need every filter to pass", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      for (const [index, key] of KEYS.entries()) {
        yield* seedPerson(index + 1, {
          properties: { [key]: "yes", both: index },
          ids: [`has ${key}`],
        });
      }
      for (const [index, key] of KEYS.entries()) {
        const filter = { key, value: "yes" };
        const set = { key, operator: "is_set" as const };
        expect(yield* found([filter])).toEqual([`has ${key}`]);
        expect(yield* found([set])).toEqual([`has ${key}`]);
        expect(yield* found([filter, { key: "both", value: index }])).toEqual([
          `has ${key}`,
        ]);
        expect(yield* found([filter, { key: "both", value: "-1" }])).toEqual(
          [],
        );
      }
      const many = Array.from({ length: 60 }, () => ({
        key: "both",
        value: [1, 2],
        operator: "exact" as const,
      }));
      expect(yield* found(many)).toEqual(["has $v.x", 'has a"b']);
    }),
  );

  it.effect("answer a backtracking pattern at once, and refuse others", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedPerson(1, { properties: { value: `${"a".repeat(5000)}!` } });
      expect(yield* matching("(a+)+$")).toEqual([]);
      const refused = yield* Effect.flip(matching("a{1001}"));
      expect(refused).toBeInstanceOf(UnreadablePattern);
    }),
  );
});
