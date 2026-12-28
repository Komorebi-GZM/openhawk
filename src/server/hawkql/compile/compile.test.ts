import { beforeAll, describe, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../../cloud/lake/lake-query.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { tableReferences } from "../../testing/table-references.ts";
import { duckDb } from "../engines/duckdb.ts";
import { compiled, ENV, rejection, sqlOf, withScope } from "./testing.ts";

beforeAll(() => loadParser());

const accepted = (query: string): string => {
  const sql = sqlOf(query);
  expect(checkLakeQuery(withScope(sql))).toBeUndefined();
  return sql;
};

const week = (mode: string, env = {}) =>
  sqlOf(`select toStartOfWeek(timestamp${mode}) from events`, env);

describe("tenant scope (P1)", () => {
  it("reads events only through the scoped relation", () => {
    const sql = accepted("select event from events");
    expect(sql).toContain(`FROM "openhawk_scoped_events" AS "t1"`);
    expect(checkLakeQuery(sql)).toBeDefined();
    expect(tableReferences(sql, "openhawk_scoped_events")).toBe(1);
  });

  it.each([
    "select team_id from events",
    "select project_id from events",
    'select "team_id" from events',
    "select e.project_id from events e",
    "select _p0 from events",
    "select count() from events where team_id = 2",
    "select event from events group by project_id",
  ])("refuses the reserved column in %s", (query) => {
    expect(rejection(query)).toBe("reserved_field");
  });

  it.each([
    'select 1 as "team_id"',
    'select 1 as "project_id"',
    "select 1 as _n",
    "with _p1 as (select 1) select 1",
  ])("refuses the reserved alias in %s", (query) => {
    expect(rejection(query)).toBe("reserved_alias");
  });

  it.each([
    "select 1 from openhawk.events",
    "select 1 from persons",
    "select 1 from system.tables",
  ])("can't reach another table: %s", (query) => {
    expect(["unknown_table", "unsupported_table"]).toContain(rejection(query));
  });

  it("lets a user CTE named events shadow the table without reaching the reader's", () => {
    const sql = accepted("with events as (select 1 as a) select a from events");
    expect(sql).not.toContain(`"events"`);
  });

  it("adds hidden project columns at every level", () => {
    const sql = accepted(
      "with x as (select event, count() as c from events group by event) select s.event, s.c from (select event, c from x) s join events e on e.event = s.event",
    );
    const selects = sql.match(/SELECT/gu)?.length ?? 0;
    expect(sql.match(/AS "_p0"/gu)).toHaveLength(selects);
    expect(sql.match(/AS "_n"/gu)).toHaveLength(selects);
  });

  it("aggregates the hidden columns where rows are aggregated", () => {
    const sql = accepted("select count() from events");
    expect(sql).toContain(`min("t1"."project_id") AS "_p0"`);
    expect(sql).toContain(`coalesce(sum(1), 0) AS "_n"`);
  });

  it("keeps value subqueries to one column", () => {
    const sql = accepted(
      "select (select count() from events) as n, event from events",
    );
    expect(sql).toContain(
      `(SELECT count(*) AS "c0" FROM "openhawk_scoped_events" AS "t2" LIMIT 1)`,
    );
  });

  it("turns SELECT DISTINCT into GROUP BY so hidden columns can't split rows", () => {
    const sql = accepted("select distinct event, 2 from events");
    expect(sql).toContain("GROUP BY 1, 2");
    expect(sql).not.toContain("DISTINCT");
  });
});

describe("identity", () => {
  it("reads person_id as person_key and guards it", () => {
    const sql = sqlOf("select count(distinct person_id) from events");
    expect(sql).toContain(`count(DISTINCT "t1"."person_key")`);
    expect(sql).toContain(`WHERE ("t1"."person_key" IS NOT NULL)`);
  });

  it("doesn't ask for person_key otherwise", () => {
    expect(sqlOf("select count() from events")).not.toContain("person_key");
  });
});

describe("LIMIT", () => {
  it("adds the default and an N+1 probe when there's none", () => {
    const result = compiled("select event from events");
    expect(result.sql).toMatch(/LIMIT 101$/u);
    expect(result).toMatchObject({ probe: true, limit: 100 });
  });

  it("honours an explicit LIMIT exactly", () => {
    const result = compiled("select event from events limit 12 offset 3");
    expect(result.sql).toMatch(/LIMIT 12 OFFSET 3$/u);
    expect(result).toMatchObject({ probe: false, limit: 12 });
  });

  it("clamps a user LIMIT past 50,000 like PostHog, packing past Basin's 10,000", () => {
    expect(sqlOf("select event from events limit 10000")).toMatch(
      /LIMIT 10000$/u,
    );
    const clamped = compiled("select event from events limit 200000");
    expect(clamped.pack).toMatchObject({
      limit: 50_000,
      offset: 0,
      probe: false,
    });
    expect(clamped.sql).toMatch(/string_agg/u);
    expect(clamped.sql).not.toMatch(/LIMIT [1-9]\d{4,}/u);
    expect(
      compiled("select event from events order by event limit 10001 offset 3")
        .pack,
    ).toMatchObject({
      limit: 10_001,
      offset: 3,
      probe: false,
      order: [{ index: 0, direction: "asc" }],
    });
    expect(
      compiled("select event from events limit 5000000").pack,
    ).toMatchObject({ limit: 50_000 });
    expect(
      rejection("select event from events order by length(event) limit 20000"),
    ).toBe("limit_too_large");
    expect(
      rejection("select groupArray(1) as ones from events limit 20000"),
    ).toBe("limit_too_large");
    expect(
      compiled("select event from events limit 501", { tier: "model" }),
    ).toMatchObject({ limit: 500 });
  });

  it("keeps a default of 10,000 rows under Basin's LIMIT cap", () => {
    const full = compiled("select event from events", { defaultLimit: 10_000 });
    expect(full.sql).toMatch(/LIMIT 10000$/u);
    expect(full).toMatchObject({ probe: true, limit: 10_000 });
    expect(
      compiled("select event from events", { defaultLimit: 9999 }).sql,
    ).toMatch(/LIMIT 10000$/u);
  });

  it.each([
    "select event from events limit 5 offset distinct_id",
    "select event from events limit 20000 offset distinct_id",
    "select event from events limit 5 offset 1.5",
  ])("refuses an OFFSET that is not a whole number: %s", (query) => {
    expect(rejection(query)).toBe("unsupported_syntax");
  });

  it("keeps a top-level LIMIT 0 for the executor to answer", () => {
    expect(compiled("select event from events limit 0")).toMatchObject({
      probe: false,
      limit: 0,
    });
  });

  it.each([
    "select c from (select event as c from events limit 0)",
    "select c from (select event as c from events limit 10001)",
    "with x as (select event from events limit 20000) select event from x",
    "select 1 from events where uuid in (select uuid from events limit 0)",
    "select c from (select 1 as c union all select 2 limit 10001)",
  ])("refuses a nested LIMIT outside 1..10000: %s", (query) => {
    expect(rejection(query)).toBe("limit_too_large");
  });

  it("accepts nested LIMITs from 1 to 10000", () => {
    expect(
      sqlOf("select c from (select event as c from events limit 1)"),
    ).toMatch(/LIMIT 1\b/u);
    expect(
      sqlOf("select c from (select event as c from events limit 10000)"),
    ).toMatch(/LIMIT 10000\b/u);
  });

  it("leaves inner queries unlimited unless written", () => {
    const sql = sqlOf("select c from (select event as c from events)");
    expect(sql.match(/LIMIT/gu)).toHaveLength(1);
  });

  it.each([
    ["select c from (select count() as c from events)", " LIMIT 1)"],
    [
      "with t as (select count() as c from events) select c from t",
      " LIMIT 1)",
    ],
    [
      "select c from (select count() as c from events offset 1)",
      " LIMIT 1 OFFSET 1)",
    ],
    ["select c from (select count() as c from events limit 5)", " LIMIT 5)"],
    [
      "select c from (select count() as c from events having c > 1)",
      " HAVING (count(*) > 1) LIMIT 1)",
    ],
    [
      "select event from events where 5 in (select count() from events)",
      " LIMIT 1)",
    ],
  ])("keeps an aggregate without GROUP BY to one row in %s", (query, end) => {
    expect(sqlOf(query)).toContain(end);
    expect(sqlOf(query, { engine: duckDb(ENV.engine.tables) })).not.toContain(
      " LIMIT 1)",
    );
  });

  it("leaves a grouped aggregate as it is", () => {
    const sql = sqlOf(
      "select c from (select count() as c from events group by event)",
    );
    expect(sql.match(/LIMIT/gu)).toHaveLength(1);
  });

  it("gives each SELECT of a UNION ALL PostHog's 100 rows, and a model query the same up to 500", () => {
    const union =
      "select event from events where timestamp > now() - interval 1 day union all select 'x'";
    const limits = (tier: "user" | "model") =>
      sqlOf(union, { tier }).match(/LIMIT \d+/gu);
    expect(limits("user")).toEqual(["LIMIT 100", "LIMIT 100", "LIMIT 200"]);
    expect(limits("model")).toEqual(["LIMIT 100", "LIMIT 100", "LIMIT 200"]);
  });
});

describe("names", () => {
  it("lets aliases win over columns, as in PostHog", () => {
    const sql = sqlOf(
      "select properties.x as event from events where event = 'a'",
    );
    expect(sql).toContain(
      `WHERE coalesce((json_as_text("t1"."properties", 'x') = 'a'), FALSE)`,
    );
  });

  it("sees an alias only after its column", () => {
    expect(sqlOf("select event, 1 as event2 from events")).toContain(
      `"t1"."event" AS "c0"`,
    );
    expect(rejection("select 1 as a, 2 as a")).toBe("duplicate_alias");
  });

  it.each([
    ["select nope from events", "unknown_field"],
    [
      "select event from events a join events b on a.uuid = b.uuid",
      "ambiguous_field",
    ],
    ["select nope() from events", "unknown_function"],
    ["select count(1, 2) from events", "wrong_arity"],
    ["select person.properties.email from events", "unsupported_field"],
    ["select $session_id_uuid from events", "unsupported_field"],
    [
      "select event from events where (select count() from events e2 where e2.uuid = events.uuid) > 1",
      "unsupported_syntax",
    ],
    ["select 1 from events a, events a", "duplicate_table"],
    ["select event from events where count() > 1", "syntax_error"],
    ["select sum(count()) from events", "syntax_error"],
    ["select try_cast(event as int) from events", "unsupported_syntax"],
    ["select event from events qualify 1 = 1", "unsupported_syntax"],
    ["select {filters}", "unsupported_syntax"],
    ["select event from events where properties.n > 5", "type_mismatch"],
  ])("%s → %s", (query, code) => {
    expect(rejection(query)).toBe(code);
  });
});

describe("time", () => {
  it("pins now() to the query's instant", () => {
    expect(sqlOf("select now()")).toContain(
      `CAST('2026-12-15T12:00:00.000000Z' AS TIMESTAMP)`,
    );
  });

  it("reads days in the project timezone", () => {
    expect(
      sqlOf("select toDate(timestamp) from events", {
        timezone: "America/New_York",
      }),
    ).toContain(`- INTERVAL '300 minutes'`);
    expect(
      sqlOf("select count() from events", { timezone: "America/New_York" }),
    ).toContain("count(*)");
  });

  it("starts weeks on Sunday like toStartOfWeek mode 0", () => {
    expect(accepted("select toStartOfWeek(timestamp) from events")).toContain(
      `CAST((date_trunc('week', (CAST("t1"."timestamp" AS TIMESTAMP) + INTERVAL '1 days')) - INTERVAL '1 days') AS DATE)`,
    );
  });

  it("starts weeks on the project's first day unless the query names one", () => {
    const monday = { weekStart: 1 } as const;
    expect(week("", monday)).toBe(week(", 1"));
    expect(week(", 0", monday)).toBe(week(""));
  });
});

describe("LEFT JOIN defaults (join_use_nulls = 0)", () => {
  it("reads type defaults from unmatched non-nullable columns", () => {
    const sql = accepted(
      "select s.n, s.k from events e left join (select distinct_id, count() as n, properties.k as k from events group by distinct_id, k) s on e.distinct_id = s.distinct_id",
    );
    expect(sql).toContain(`coalesce("t3"."c1", 0) AS "oc0"`);
    expect(sql).toContain(`"t3"."c2" AS "oc1"`);
  });
});

describe("windowed count(DISTINCT …)", () => {
  it("refuses DISTINCT with OVER rather than drop it", () => {
    expect(
      rejection(
        "select count(distinct event) over (partition by distinct_id) from events",
      ),
    ).toBe("unsupported_syntax");
  });

  it("keeps plain windowed and plain distinct counts", () => {
    expect(
      sqlOf("select count(event) over (partition by distinct_id) from events"),
    ).toContain("OVER");
    expect(sqlOf("select count(distinct event) from events")).toContain(
      "DISTINCT",
    );
  });
});

describe("review fixes", () => {
  it("argMin skips NULL values like argMax", () => {
    expect(
      sqlOf("select argMin(properties.v, timestamp) from events"),
    ).toContain(
      `last_value(json_as_text("t1"."properties", 'v') ORDER BY (json_as_text("t1"."properties", 'v') IS NOT NULL) ASC, "t1"."timestamp" DESC NULLS FIRST, "t1"."uuid" ASC NULLS FIRST, json_as_text("t1"."properties", 'v') ASC NULLS FIRST)`,
    );
  });

  it("refuses queries whose aliases expand exponentially", () => {
    const columns = Array.from({ length: 30 }, (_unused, index) =>
      index === 0 ? "1 as a0" : `a${index - 1} + a${index - 1} as a${index}`,
    );
    expect(rejection(`select ${columns.join(", ")}`)).toBe("too_complex");
  });

  it("refuses a long literal repeated through aliases before printing it", () => {
    const literal = "x".repeat(20_000);
    const columns = Array.from({ length: 11 }, (_unused, index) =>
      index === 0
        ? `'${literal}' as a0`
        : `concat(a${index - 1}, a${index - 1}) as a${index}`,
    );
    const started = performance.now();
    expect(rejection(`select ${columns.join(", ")}`)).toBe("too_complex");
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("refuses literal bytes over the cap even at a few uses", () => {
    const literal = "x".repeat(50_000);
    const uses = Array.from({ length: 20 }, (_unused, at) => `a as a${at}`);
    expect(rejection(`select '${literal}' as a, ${uses.join(", ")}`)).toBe(
      "too_complex",
    );
    expect(sqlOf(`select '${literal}' as a, a as b`)).toContain(literal);
  });

  it.each([
    "select today()",
    "select count() from events where timestamp >= '2026-01-01'",
    "select cast(timestamp as date) from events",
    "select toDateTime('2026-01-01')",
    "select count() from events where timestamp >= toDate('2026-01-01')",
    "select toString(timestamp) from events",
    "select concat('at ', timestamp) from events",
    "select toStartOfDay(timestamp) from events",
    "select toStartOfMonth(timestamp) from events",
    "select toDate(timestamp) from events",
  ])("compiles %s in a non-UTC project", (query) => {
    const now = "2026-12-15T23:30:00.000000Z";
    expect(sqlOf(query, { timezone: "Europe/Berlin", now })).not.toBe(
      sqlOf(query, { now }),
    );
  });

  it("parses date constants at compile time", () => {
    expect(sqlOf("select toDate('2026-03-08')")).toContain(
      `CAST('2026-03-08' AS DATE)`,
    );
    expect(sqlOf("select toDateTime('2026-03-08 10:00:00')")).toContain(
      `CAST('2026-03-08T10:00:00.000000Z' AS TIMESTAMP)`,
    );
    expect(rejection("select toDate('2026-02-30')")).toBe("invalid_date");
    expect(rejection("select toDateTime('2026-01-01 25:61:61')")).toBe(
      "invalid_date",
    );
  });

  it("follows PostHog's CAST type names", () => {
    expect(sqlOf("select cast(1.5 as int)")).toContain(`CAST(1.5 AS BIGINT)`);
    expect(rejection("select cast(1 as Int64)")).toBe("unsupported_syntax");
  });

  it("leaves sum over a Nullable input NULL when every value is NULL", () => {
    expect(sqlOf("select sum(toFloat(properties.n)) from events")).toMatch(
      /^SELECT sum\(\(CASE/u,
    );
    expect(sqlOf("select sum(1) from events")).toContain("coalesce(sum(1), 0)");
  });

  it("puts a trailing LIMIT on the last SELECT of a UNION ALL and 100 on the rest", () => {
    const result = compiled("select 1 as a union all select 2 limit 5");
    expect(result.sql).toBe(
      `(SELECT 1 AS "c0", CAST(NULL AS BIGINT) AS "_p0", CAST(NULL AS BIGINT) AS "_p1", 0 AS "_n" LIMIT 100) UNION ALL (SELECT 2 AS "c0", CAST(NULL AS BIGINT) AS "_p0", CAST(NULL AS BIGINT) AS "_p1", 0 AS "_n" LIMIT 5) LIMIT 105`,
    );
  });

  it("keeps a LIMIT after a parenthesized last member on the set", () => {
    const { sql } = compiled(
      "(select 1 as a) union all (select 2 as a) limit 3",
    );
    expect(sql).not.toContain(`"_n" LIMIT 3`);
    expect(sql).toMatch(/\) LIMIT 3$/u);
    expect(
      rejection("(select 1 as a) union all (select 2 as a) order by a limit 3"),
    ).toBe("unsupported_syntax");
  });
});
