import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const LINK = String.raw`a.nav:attr__class="nav"href="/docs"nth-child="1"nth-of-type="1"text="Say \"hi\""`;
const BUTTON_IN_LINK = `button:nth-child="1"nth-of-type="1"text="Go";${LINK}`;
const LABELLED_A = 'article:nth-child="1"nth-of-type="1"text="a"';

const EVENTS = [
  record(1, { $elements_chain: LINK }),
  record(2, { $elements_chain: BUTTON_IN_LINK }),
  record(3, { $elements_chain: LABELLED_A }),
  record(4, { $elements_chain: "" }),
  record(5, { foo: "bar" }),
];

const answers = (query: string) =>
  Effect.map(runOnStandIn(query, EVENTS), ({ rows }) => rows);

describe("elements_chain, as PostHog's events table has it", () => {
  it.effect("is the chain the SDK sent, or empty text without one", () =>
    Effect.gen(function* test() {
      expect(
        yield* answers(
          "SELECT distinct_id, elements_chain FROM events ORDER BY distinct_id",
        ),
      ).toEqual([
        ["d1", LINK],
        ["d2", BUTTON_IN_LINK],
        ["d3", LABELLED_A],
        ["d4", ""],
        ["d5", ""],
      ]);
    }),
  );

  it.effect("answers PostHog's filter for a tag name", () =>
    Effect.gen(function* test() {
      expect(
        yield* answers(
          String.raw`SELECT e.distinct_id FROM events AS e WHERE e.elements_chain =~ '(^|;)a(\\.|$|;|:)' ORDER BY e.distinct_id`,
        ),
      ).toEqual([["d1"], ["d2"]]);
    }),
  );

  it.effect("counts events without a chain as empty, not NULL", () =>
    Effect.gen(function* test() {
      expect(
        yield* answers(
          "SELECT elements_chain, count() AS total FROM events GROUP BY elements_chain ORDER BY total DESC LIMIT 1",
        ),
      ).toEqual([["", 2]]);
    }),
  );

  it.effect("is in SELECT * between distinct_id and created_at", () =>
    Effect.gen(function* test() {
      const { compiled, rows } = yield* runOnStandIn(
        "SELECT * FROM events WHERE distinct_id = 'd1'",
        EVENTS,
      );
      const columns = compiled.columns.map(({ label }) => label);
      const at = columns.indexOf("elements_chain");
      expect(columns.slice(at - 1, at + 2)).toEqual([
        "distinct_id",
        "elements_chain",
        "created_at",
      ]);
      expect(rows.map((row) => row[at])).toEqual([LINK]);
      expect(columns).toContain("elements_chain_href");
    }),
  );

  it.effect.each([
    ["the clicked link's", LINK, "/docs"],
    ["a parent link's", BUTTON_IN_LINK, "/docs"],
    ["the innermost of two", `a:href="/inner";${LINK}`, "/inner"],
    ["not another attribute ending in href", 'a:attr__href="/no"', ""],
    ["up to the first quote", String.raw`a:href="/a\"b"`, "/a\\"],
    ["across a line break", 'a:href="/a\nb"text="Go"', "/a\nb"],
    ["one after a line break", 'a:attr__title="a\nb"href="/c"', "/c"],
    ["empty when the link's is", 'a:href=""', ""],
    ["empty without a link", LABELLED_A, ""],
    ["empty without a chain", undefined, ""],
  ] as const)("elements_chain_href is %s", ([, chain, href]) =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "SELECT elements_chain_href FROM events",
        [record(1, chain === undefined ? {} : { $elements_chain: chain })],
      );
      expect(rows).toEqual([[href]]);
    }),
  );
});

// PostHog's recorded answers for these two events.
const NESTED =
  'a.nav:attr__class="nav"attr_id="go"href="/docs"text="Say hi";button:attr_id="b1"text="Go";div:text="Go"';
const LISTED = 'li:nth-child="2"text="One";a:text="Two"attr_id="x"';

const STAR = [
  "uuid",
  "event",
  "properties",
  "timestamp",
  "distinct_id",
  "elements_chain",
  "created_at",
  "$session_id",
  "$window_id",
  "person_mode",
  "$group_0",
  "$group_1",
  "$group_2",
  "$group_3",
  "$group_4",
  "elements_chain_href",
  "elements_chain_texts",
  "elements_chain_ids",
  "elements_chain_elements",
];

const ADDED = [
  "person_mode",
  "elements_chain_texts",
  "elements_chain_ids",
  "elements_chain_elements",
];

const CLICKS = [
  record(1, { $elements_chain: NESTED }, { process_person: true }),
  record(2, { $elements_chain: LISTED, $process_person_profile: false }),
  record(3, {}),
];

const EXPECTED = [
  ["full", ["Say hi", "Go"], ["go", "b1"], ["a", "button"]],
  ["propertyless", ["One", "Two"], ["x"], ["a"]],
  ["full", [], [], []],
];

const read = (value: unknown): unknown =>
  typeof value === "string" && value.startsWith("[")
    ? JSON.parse(value)
    : value;

describe.each([
  ["R2 SQL's stand-in", runOnStandIn],
  ["DuckDB", runInMemory],
] as const)("an event's people mode and element lists on %s", (_name, run) => {
  it.effect.each([
    ["", 0],
    [", properties.plan", 1],
    [", person_id", 1],
  ] as const)("have PostHog's values by name%s", ([more, extra]) =>
    Effect.gen(function* test() {
      const { rows } = yield* run(
        `SELECT ${ADDED.join(", ")}${more} FROM events ORDER BY distinct_id`,
        CLICKS,
      );
      expect(
        rows.map((row) =>
          row.slice(0, row.length - extra).map((cell) => read(cell)),
        ),
      ).toEqual(EXPECTED);
    }),
  );

  it.effect.each(["", " LIMIT 20000"])(
    "are in SELECT * in PostHog's order%s",
    (limit) =>
      Effect.gen(function* test() {
        const { compiled, rows } = yield* run(
          `SELECT * FROM events ORDER BY distinct_id${limit}`,
          CLICKS,
        );
        const { columns } = compiled.pack ?? compiled;
        expect(columns.map(({ label }) => label)).toEqual(STAR);
        expect(
          rows.map((row) => ADDED.map((name) => read(row[STAR.indexOf(name)]))),
        ).toEqual(EXPECTED);
      }),
  );

  it.effect.each(["", " LIMIT 20000"])(
    "keep whatever a visitor's text holds in one entry%s",
    (limit) =>
      Effect.gen(function* test() {
        const odd = "x\u{E000}\u{E001}y\u{FDD0}z\u{E001}";
        const { rows } = yield* run(
          `SELECT elements_chain_texts FROM events${limit}`,
          [record(1, { $elements_chain: `a:text="${odd}";button:text="Go"` })],
        );
        expect(rows.map((row) => row.map((cell) => read(cell)))).toEqual([
          [[odd.replace("\u{FDD0}", "\u{FFFD}"), "Go"]],
        ]);
      }),
  );

  it.effect("can be filtered and counted", () =>
    Effect.gen(function* test() {
      const { rows } = yield* run(
        "SELECT countIf(has(elements_chain_texts, 'Go')), countIf(person_mode = 'propertyless'), countIf(length(elements_chain_ids) = 0) FROM events",
        CLICKS,
      );
      expect(rows).toEqual([[1, 1, 1]]);
    }),
  );
});
