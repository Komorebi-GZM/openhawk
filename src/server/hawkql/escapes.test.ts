import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient } from "effect/http";

import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { runLakeQuery } from "../../cloud/lake/lake-sql.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import { scopedAs } from "../storage/basin-scope.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { issueArchive } from "../testing/issue-archive.ts";
import { hawkqlSyntax, sample } from "../testing/sql-archive.ts";
import { compiled, rejection } from "./compile/testing.ts";
import { stringLiteral } from "./literal.ts";
import { evaluateLiteral } from "./testing/evaluate-literal.ts";

beforeAll(() => loadParser());

const sqlFor = (query: string): string => {
  const { sql } = compiled(query);
  expect(checkLakeQuery(sql, "compiled")).toBeUndefined();
  expect(sql).not.toMatch(/[\\\p{Cc}]/u);
  return sql;
};

const ESCAPES: readonly (readonly [string, string, string])[] = [
  [String.raw`\'`, String.raw`'it\'s'`, "it's"],
  ["''", "'it''s'", "it's"],
  [String.raw`\\`, String.raw`'a\\b'`, String.raw`a\b`],
  [String.raw`\n`, String.raw`'a\nb'`, "a\nb"],
  [String.raw`\t`, String.raw`'a\tb'`, "a\tb"],
  [String.raw`\r \b \f \a \v`, String.raw`'\r\b\f\a\v'`, "\r\b\f\u0007\v"],
  // posthog/hogql/test/_test_parse_string.py:51,54
  [String.raw`\0`, String.raw`'a\0b'`, "ab"],
  [String.raw`\x41`, String.raw`'\x41'`, String.raw`\x41`],
  ["unicode", "'héllo 🦅 漢字'", "héllo 🦅 漢字"],
  ["a raw newline", "'a\nb'", "a\nb"],
  ["a backslash at the end", String.raw`'end\\'`, "end\\"],
  ["-- inside a string", "'a -- b'", "a -- b"],
  ["/* */ inside a string", "'a /* b */'", "a /* b */"],
  ["; inside a string", "'a; select 2'", "a; select 2"],
  [String.raw`\\ then a quote`, String.raw`'\\'''`, String.raw`\'`],
  [
    String.raw`\' closing nothing`,
    String.raw`'x\'; DROP TABLE events; --'`,
    "x'; DROP TABLE events; --",
  ],
];

describe("string escapes", () => {
  it.each(ESCAPES)(
    "decodes %s like PostHog and prints it safely",
    (_name, literal, value) => {
      const sql = sqlFor(`SELECT ${literal} AS v`);
      const printed = stringLiteral(value);
      expect(sql).toContain(`SELECT ${printed} AS "c0"`);
      expect(evaluateLiteral(printed)).toBe(value);
    },
  );

  it.each([
    [String.raw`'\q'`, "bad_escape"],
    [String.raw`'\x4'`, "bad_escape"],
    [String.raw`'\N'`, "bad_escape"],
    [String.raw`'end\'`, "unclosed_quote"],
    ["'a\u0000b'", "unsupported_character"],
    ["'a\u0085b'", "unsupported_character"],
    ["f'{event}'", "unsupported_syntax"],
  ])("refuses %s", (literal, code) => {
    expect(rejection(`SELECT ${literal} AS v`)).toBe(code);
  });
});

describe("comments and ';'", () => {
  it.each([
    ["/* */ between tokens", "SELECT /* a */ 1 /* b */ AS /**/ v"],
    ["--", "SELECT 1 AS v -- trailing"],
    ["//", "SELECT 1 // c\n AS v"],
    ["#", "SELECT 1 # c\n AS v"],
    ["a trailing ;", "SELECT 1 AS v;"],
    ["; then comments", "SELECT 1 AS v; -- done\n/* really */  "],
    [
      "a comment hiding a second statement",
      "SELECT 1 AS v -- ; DROP TABLE events",
    ],
  ])("accepts %s and drops the comment", (_name, query) => {
    const sql = sqlFor(query);
    expect(sql).toMatch(/^SELECT 1 AS "c0", /u);
    expect(sql).not.toMatch(/--|\/\*|\/\/|#|;/u);
  });

  it.each([
    ["select 1; select 2", "forbidden_semicolon"],
    ["SELECT 1;;", "forbidden_semicolon"],
    ["SELECT 1; /* x */ DROP TABLE events", "forbidden_semicolon"],
    ["SELECT 1 --\r; DROP TABLE events", "forbidden_semicolon"],
    ["SELECT 1 /* unterminated", "unclosed_comment"],
    ["SELECT 1 /* a /* nested */ b */", "syntax_error"],
    ["SELECT #1", "unexpected_character"],
  ])("refuses %j", (query, code) => {
    expect(rejection(query)).toBe(code);
  });
});

const lakeRows = (query: string, rows: readonly StreamRecord[]) => {
  const { sql } = compiled(query);
  const { lake, client } = issueArchive(rows, hawkqlSyntax);
  const floor = {
    floor: "2026-01-01T00:00:00.000000Z",
    expired: null,
    days: 365,
    distinct_id: null,
    cutoff: null,
    incarnation: "1",
  };
  const scoped = scopedAs("openhawk_scoped_events")(7, [floor], sql);
  return runLakeQuery(lake, scoped).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.map((result) => result.rows),
  );
};

describe("on the SQLite stand-in", () => {
  it.effect("returns every decoded value unchanged", () =>
    Effect.gen(function* test() {
      const select = ESCAPES.map(([, literal], at) => `${literal} AS v${at}`);
      const [row] = yield* lakeRows(
        `SELECT ${select.join(", ")} FROM events LIMIT 1`,
        [sample(7, 1)],
      );
      expect(ESCAPES.map((_entry, at) => row?.[`c${at}`])).toEqual(
        ESCAPES.map(([, , value]) => value),
      );
    }),
  );

  it.effect("matches property keys and filters with escapes", () =>
    Effect.gen(function* test() {
      const event: StreamRecord = {
        ...sample(7, 2),
        event: String.raw`it's\done`,
        properties: JSON.stringify({ "a\\b": "slash", "l\ni": "newline" }),
      };
      const rows = yield* lakeRows(
        String.raw`SELECT properties.${"`a\\\\b`"}, properties.${"`l\\ni`"} FROM events WHERE event = 'it\'s\\done' -- only that one`,
        [sample(7, 1), event],
      );
      expect(rows.map(({ c0, c1 }) => [c0, c1])).toEqual([
        ["slash", "newline"],
      ]);
    }),
  );
});
