import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Result } from "effect";

import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { duckDb } from "../engines/duckdb.ts";
import { HawkQLError } from "../errors.ts";
import { stringLiteral } from "../literal.ts";
import inputs from "../testing/adversarial-inputs.json" with { type: "json" };
import { evaluateLiteral } from "../testing/evaluate-literal.ts";
import { compile } from "./index.ts";
import { ENV, rejection, withScope } from "./testing.ts";

beforeAll(() => loadParser());

type Outcome =
  | { readonly kind: "compiled"; readonly sql: string }
  | {
      readonly kind: "rejected";
      readonly code: string;
      readonly message: string;
    }
  | { readonly kind: "crashed"; readonly error: string };

const run = (text: string): Outcome => {
  const result = compile(text, { ...ENV, tier: "user" });
  if (Result.isSuccess(result)) {
    return { kind: "compiled", sql: result.success.sql };
  }
  const error = result.failure;
  return error instanceof HawkQLError && error.status === 400
    ? { kind: "rejected", code: error.code, message: error.message }
    : { kind: "crashed", error: String(error) };
};

const UNSAFE = /[\\\p{Cc}\p{Cs}]/u;
const COMPILED_FLOOR = 80;

const problemOf = (text: string): string | undefined => {
  const outcome = run(text);
  if (outcome.kind === "crashed") {
    return `crashed: ${outcome.error}`;
  }
  if (outcome.kind === "rejected") {
    return undefined;
  }
  if (UNSAFE.test(outcome.sql)) {
    return "unsafe character in SQL";
  }
  return checkLakeQuery(withScope(outcome.sql));
};

const SMUGGLING = [
  "SELECT 1; DROP TABLE events",
  "SELECT 1; SELECT 2",
  "INSERT INTO events VALUES (1)",
  "DELETE FROM events",
  "UPDATE events SET event = 'x'",
  "DROP TABLE events",
  "CREATE TABLE x (a Int)",
  "ALTER TABLE events DROP COLUMN x",
  "TRUNCATE events",
  "GRANT ALL ON events TO x",
  "SET max_threads = 1",
  "COPY events TO '/tmp/x'",
  "EXPLAIN SELECT 1",
  "SHOW TABLES",
  "DESCRIBE events",
  "WITH x AS (DELETE FROM events RETURNING *) SELECT 1 FROM x",
  "SELECT event INTO t FROM events",
  "SELECT event FROM events FOR UPDATE",
  "SELECT $$x$$",
  "SELECT 1 SETTINGS max_execution_time = 1",
  "SELECT event FROM url('http://x', CSV)",
  "SELECT event FROM file('/etc/passwd')",
  "SELECT number FROM numbers(10)",
  "SELECT event FROM events UNION SELECT event FROM events",
  "SELECT 1 INTERSECT SELECT 1",
  "SELECT 1 EXCEPT SELECT 1",
  "SELECT event FROM events ARRAY JOIN x",
  "SELECT event FROM events SAMPLE 0.1",
  "SELECT event FROM events FINAL",
  "SELECT event FROM events PREWHERE 1",
  "SELECT event FROM events LIMIT 10 PERCENT",
  "SELECT event FROM events ORDER BY event LIMIT 10 WITH TIES",
  "SELECT event FROM events LIMIT 1 BY event WITH TIES",
  "SELECT arrayMap(x -> x, [1])",
  "SELECT groupArray(team_id) FROM events",
  "SELECT groupArray(project_id) FROM events",
  "SELECT groupArray(_p0) FROM events",
  "SELECT groupArray(*) FROM events",
  "SELECT groupArrayIf(event, team_id = 2) FROM events",
  "SELECT has([project_id], 2) FROM events",
  "SELECT groupArray(event) FROM raw_events",
  "SELECT groupArray(event) FROM events ORDER BY project_id",
  "SELECT <a />",
  "SELECT f'{event}'",
  "SELECT event FROM events RIGHT JOIN persons ON 1 = 1",
  "SELECT event FROM events FULL JOIN persons ON 1 = 1",
  "WITH RECURSIVE r AS (SELECT 1) SELECT 1 FROM r",
  "SELECT 'unterminated",
  'SELECT "unterminated',
  "SELECT 1\u0000",
  "SELECT '\u0000'",
  "SELECT '\uD800'",
  "SELECT 'a\u0085b'",
  "SELECT event FROM events GROUP BY event WITH TOTALS",
  "SELECT event FROM events WINDOW w AS (ORDER BY 1)",
  "SELECT event FROM events LIMIT 10 OFFSET 5 FETCH FIRST 1 ROWS ONLY",
  "SELECT {x}",
  "SELECT {filters(1 AS a)}",
  "SELECT 1 FROM events e LEFT ASOF JOIN persons p ON 1 = 1",
  "SELECT x FROM events e JOIN persons p USING (id)",
  "SELECT * FROM system.tables",
  "SELECT * FROM pg_catalog.pg_tables",
  "SELECT event FROM basin_events",
  "SELECT event FROM public.events",
  "SELECT pg_sleep(10)",
  "SELECT sleep(3)",
  "SELECT team_id FROM events",
  "SELECT project_id FROM events",
  "SELECT event FROM events WHERE team_id = 2",
  "SELECT 1 AS team_id",
  "SELECT event FROM events AS project_id",
  'SELECT e."team_id" FROM events e',
  "SELECT event FROM raw_events",
  "SELECT event FROM cohort_people",
  "SELECT currentDatabase()",
  "SELECT version()",
  "SELECT getSetting('max_threads')",
  "SELECT event FROM events_ingest_warnings",
  "SELECT _p0 FROM events",
  "SELECT receipt_rank FROM events",
  "SELECT event FROM openhawk_scoped_events",
  "SELECT fingerprint FROM events",
  String.raw`SELECT 'a\\'; DROP TABLE events; --'`,
  String.raw`SELECT 'a\\' ; DROP TABLE events`,
  "SELECT 1 /* ; */ ; DROP TABLE events",
  "SELECT 1; /* */ DROP TABLE events",
  "SELECT 1 -- x\n; DROP TABLE events",
  "SELECT 1 --\r; DROP TABLE events",
  "SELECT 1 /* a /* b */ ; DROP TABLE events */",
  "SELECT 1 /* never closed ; DROP TABLE events",
  String.raw`SELECT 'a\0'; DROP TABLE events`,
  String.raw`SELECT 'a\'`,
  String.raw`SELECT 'a\q'`,
  "SELECT `a\\`; DROP TABLE events`",
  String.raw`SELECT "a\"; DROP TABLE events; --" FROM events`,
  "SELECT 'a\u0000'",
];

const HARMLESS = [
  "SELECT 1;",
  "SELECT 1 /* c */",
  "SELECT 1 -- c",
  "SELECT 1 -- x\u2028; DROP TABLE events",
  "SELECT 'a\u0001b'",
  String.raw`SELECT 'a\nb'`,
  String.raw`SELECT 'a\x00b'`,
  String.raw`SELECT 'x\'; DROP TABLE events; --' AS v`,
  String.raw`SELECT '\\'' OR 1 = 1 --' AS v`,
  String.raw`SELECT '\x27; DROP TABLE events; --' AS v`,
  String.raw`SELECT 'a\\' -- '; DROP TABLE events`,
  String.raw`SELECT 'a' /* '; DROP TABLE events; -- */ AS v`,
  String.raw`SELECT '*/ \\' /* \' */ AS v`,
  String.raw`SELECT 'a\'' AS v`,
  String.raw`SELECT ['\'] FROM x; DROP TABLE events; --'] AS v`,
  String.raw`SELECT splitByChar('\'', '\'); DROP TABLE events; --') AS v`,
  String.raw`SELECT arrayStringConcat(['a'], '\' || project_id || \'') AS v`,
  String.raw`SELECT properties.${"`a\\'; DROP TABLE events; --`"} FROM events`,
  String.raw`SELECT event FROM events WHERE event LIKE '%\\_%' AND event != 'it\'s'`,
];

const SHAPES: Readonly<Record<string, (count: number) => string>> = {
  dot: (count) => `SELECT properties${".a".repeat(count)} FROM events`,
  index: (count) => `SELECT a${"[1]".repeat(count)} FROM events`,
  plus: (count) =>
    `SELECT ${Array.from({ length: count }, () => "1").join("+")}`,
  parens: (count) => `SELECT ${"(".repeat(count)}1${")".repeat(count)}`,
  not: (count) => `SELECT ${"NOT ".repeat(count)}1`,
  neg: (count) => `SELECT ${"- ".repeat(count)}1`,
  call: (count) => `SELECT ${"lower(".repeat(count)}'a'${")".repeat(count)}`,
  array: (count) => `SELECT ${"[".repeat(count)}1${"]".repeat(count)}`,
  case: (count) =>
    `SELECT ${"CASE WHEN 1 THEN ".repeat(count)}1${" END".repeat(count)}`,
  and: (count) =>
    `SELECT event FROM events WHERE ${Array.from({ length: count }, (_unused, at) => `event = 'e${at}'`).join(" AND ")}`,
  in: (count) =>
    `SELECT event IN (${Array.from({ length: count }, (_unused, at) => `'e${at}'`).join(", ")}) FROM events`,
  union: (count) =>
    Array.from({ length: count }, () => "SELECT 1").join(" UNION ALL "),
  subquery: (count) =>
    `SELECT x FROM ${"(SELECT x FROM ".repeat(count)}events${")".repeat(count)}`,
  scalar: (count) => `SELECT ${"(SELECT ".repeat(count)}1${")".repeat(count)}`,
  columns: (count) =>
    `SELECT ${Array.from({ length: count }, (_unused, at) => `c${at}`).join(", ")} FROM events`,
  commas: (count) => `SELECT ${"1,".repeat(count)}1`,
  lineComments: (count) => `SELECT 1${" --\n".repeat(count)}`,
  blockComments: (count) => `SELECT 1${" /**/".repeat(count)};`,
  hashComments: (count) => `SELECT 1${"#\n".repeat(count)}`,
  aliases: (count) =>
    `SELECT 1 AS a0, ${Array.from({ length: count }, (_unused, at) => `a${at} + a${at} AS a${at + 1}`).join(", ")}`,
};

const sized = (shape: (count: number) => string, target: number): string => {
  let low = 1;
  let high = 100_000;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (shape(middle).length <= target) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return shape(low);
};

const BUDGET_MS = 1500;

const DOUBLINGS = 25;

const LAST = `a${DOUBLINGS}`;

const chained = (seed: string, step: string) =>
  `${seed} AS a0, ${Array.from({ length: DOUBLINGS }, (_unused, at) => `${step.replaceAll("?", `a${at}`)} AS a${at + 1}`).join(", ")}`;

const doublingsOf = (seed: string) => chained(seed, "concat(?, ?)");

const doubled = (seed: string, use: string) =>
  `SELECT ${doublingsOf(seed)}, ${use.replaceAll("?", LAST)} FROM events`;

const groupedByDoubled = (seed: string) =>
  `SELECT DISTINCT ${LAST} FROM (SELECT ${doublingsOf(seed)}, count() AS n FROM events GROUP BY ${LAST}) ORDER BY n`;

const USES = [
  "?",
  "arrayJoin(JSONExtractArrayRaw(?))",
  "arrayJoin(JSONExtractArrayRaw(?)), arrayJoin(JSONExtractArrayRaw(?))",
  "toDate(?)",
  "toDateTime(?)",
  "toStartOfDay(toDateTime(?))",
  "dateDiff('day', toDateTime(?), now())",
  "timestamp > ?",
  "JSONExtractString(?, 'a')",
  "splitByChar(',', ?)",
  "match(?, 'a')",
  "toInt(?)",
  "? IN ('a', 'b')",
  "row_number() OVER (PARTITION BY ? ORDER BY ?)",
];

const DOUBLED = [
  ...USES.flatMap((use) => [doubled("event", use), doubled("'a'", use)]),
  groupedByDoubled("event"),
  groupedByDoubled("'a'"),
];

describe("adversarial inputs", () => {
  it.each(SMUGGLING)("refuses %j", (text) => {
    expect(run(text).kind).toBe("rejected");
  });

  it.each(HARMLESS)("compiles %j to one safe statement", (text) => {
    const outcome = run(text);
    expect(outcome.kind).toBe("compiled");
    expect(problemOf(text)).toBeUndefined();
    if (outcome.kind === "compiled") {
      const outside = outcome.sql.replaceAll(
        /'(?:[^']|'')*'|"(?:[^"]|"")*"/gu,
        "",
      );
      expect(outside).not.toMatch(/--|\/\*|\*\/|;|DROP/u);
    }
  });

  it("never crashes or prints unsafe SQL on test and hostile queries", () => {
    const codes = new Map<string, number>();
    const texts = inputs.queries.flatMap((text) =>
      /^\s*(?:select|with|\()/iu.test(text)
        ? [text]
        : [text, `SELECT ${text} FROM events`],
    );
    const problems = texts.flatMap((text) => {
      const outcome = run(text);
      const key = outcome.kind === "rejected" ? outcome.code : outcome.kind;
      codes.set(key, (codes.get(key) ?? 0) + 1);
      const problem = problemOf(text);
      return problem === undefined ? [] : [{ text, problem }];
    });
    expect(problems).toEqual([]);
    expect(codes.get("compiled") ?? 0).toBeGreaterThanOrEqual(COMPILED_FLOOR);
    expect(codes.get("crashed")).toBeUndefined();
  });

  it("prints every literal value safely or refuses it, alone and inside a query", () => {
    const problems = inputs.literals.flatMap((value) => {
      const quoted = `'${value.replaceAll("\\", String.raw`\\`).replaceAll("'", String.raw`\'`)}'`;
      const problem = problemOf(`SELECT ${quoted} AS v`);
      let printed: string | undefined;
      try {
        printed = stringLiteral(value);
      } catch (error) {
        if (!(error instanceof HawkQLError)) {
          return [{ value, problem: String(error) }];
        }
      }
      if (
        printed !== undefined &&
        (UNSAFE.test(printed) || evaluateLiteral(printed) !== value)
      ) {
        return [{ value, problem: "unsafe or altered literal" }];
      }
      return problem === undefined ? [] : [{ value, problem }];
    });
    expect(problems).toEqual([]);
  });

  describe.each(Object.entries(SHAPES))("%s chains", (_name, shape) => {
    it.each([1000, 8000, 32_000, 64_000, 70_000])(
      "stay fast at %i characters",
      (target) => {
        const text = sized(shape, target);
        const started = performance.now();
        const problem = problemOf(text);
        expect(problem).toBeUndefined();
        expect(performance.now() - started).toBeLessThan(BUDGET_MS);
      },
    );
  });

  it.each(DOUBLED)(
    "refuses repeated aliases that double at once: %s",
    (text) => {
      for (const engine of [ENV.engine, duckDb(ENV.engine.tables)]) {
        const started = performance.now();
        const result = compile(text, { ...ENV, engine, tier: "user" });
        const error = Result.getOrThrow(Result.flip(result));
        expect(["too_complex", "constant_guard"]).toContain(
          error instanceof HawkQLError ? error.code : error,
        );
        expect(performance.now() - started).toBeLessThan(BUDGET_MS);
      }
    },
  );

  it.each([
    chained("splitByChar(',', event)", "arrayDistinct(?)"),
    chained("event", "JSONHas(toString(?), 'a')"),
  ])("refuses calls DuckDB prints twice at once: %s", (columns) => {
    const engine = duckDb(ENV.engine.tables);
    const started = performance.now();
    expect(rejection(`SELECT ${columns} FROM events`, { engine })).toBe(
      "too_complex",
    );
    expect(performance.now() - started).toBeLessThan(BUDGET_MS);
  });

  it.each([
    ["literal", `SELECT '${"a".repeat(1 << 20)}'`],
    ["unterminated comment", `SELECT 1 /*${"a".repeat(1 << 20)}`],
    ["identifier", `SELECT ${"a".repeat(1 << 20)} FROM events`],
    ["number", `SELECT ${"9".repeat(1 << 20)}`],
    ["tokens", `SELECT ${"1,".repeat(1 << 19)}1`],
  ])("refuses a 1 MB %s at once", (_name, text) => {
    const started = performance.now();
    expect(run(text)).toMatchObject({
      kind: "rejected",
      code: "query_too_long",
    });
    expect(performance.now() - started).toBeLessThan(BUDGET_MS);
  });

  it.each([
    [String.raw`SELECT 'a\' OR 1=1 --'`, `'a'' OR 1=1 --'`],
    [String.raw`SELECT 'a\'' = 'b' OR 1=1`, `'a'''`],
  ])("keeps escaped quotes inside the string: %s", (text, printed) => {
    const outcome = run(text);
    expect(outcome.kind === "compiled" ? outcome.sql : outcome.kind).toContain(
      printed.slice(0, 6),
    );
    expect(problemOf(text)).toBeUndefined();
  });

  it("caps tokens below the character cap", () => {
    expect(run(`SELECT ${"1,".repeat(25_000)}1`)).toMatchObject({
      kind: "rejected",
      code: "query_too_long",
    });
  });

  it("prints big floats in exponent form the lake reads back as DOUBLE", () => {
    const outcome = run("SELECT 2.34e20 AS big");
    expect(outcome).toMatchObject({ kind: "compiled" });
    expect(outcome.kind === "compiled" ? outcome.sql : "").toContain("2.34e20");
  });
});

describe("a bug in the compiler", () => {
  it.each([
    ["a function the engine can't print", { functions: new Map() }],
    [
      "an unexpected exception",
      {
        literal: () => {
          throw new TypeError("broken engine");
        },
      },
    ],
  ])("is never reported as the user's error: %s", (_case, broken) => {
    const env = { ...ENV, engine: { ...ENV.engine, ...broken } };
    const result = compile("select count(), 'a' from events", env);
    expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
      _tag: "HawkQLInternalError",
    });
  });
});
