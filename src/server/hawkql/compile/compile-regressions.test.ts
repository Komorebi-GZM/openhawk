import { beforeAll, describe, expect, it } from "@effect/vitest";

import { r2SqlRejection } from "../../../cloud/lake/reads/r2-sql-rules.ts";
import { loadParser } from "../../../cloud/sql/check-query.ts";
import { tableReferences } from "../../testing/table-references.ts";
import { duckDb } from "../engines/duckdb.ts";
import { compiled, rejection, sqlOf } from "./testing.ts";

beforeAll(() => loadParser());

describe("errors", () => {
  it("reads the computed exception fingerprint and the session in one query", () => {
    const sql = sqlOf(
      "select properties.$exception_fingerprint as issue, count(distinct $session_id) from events where event = '$exception' and properties.$exception_type = 'TypeError' group by issue",
    );
    expect(sql).toContain(
      `coalesce("t1"."fingerprint", json_as_text("t1"."properties", '$exception_fingerprint'))`,
    );
    expect(sql).toContain(`count(DISTINCT coalesce("t1"."session_id", ''))`);
    expect(sql).toContain(`json_as_text("t1"."properties", '$exception_type')`);
  });
});

describe("property names in brackets", () => {
  it.each([
    [
      "select properties['page-type'] as t, count() from events where properties['page-type'] is not null group by t",
      "select properties.`page-type` as t, count() from events where properties.`page-type` is not null group by t",
    ],
    [
      "select e.properties['$set']['e-mail'] as email from events e",
      "select e.properties.$set.`e-mail` as email from events e",
    ],
  ])("compiles %s like the dotted form", (brackets, dotted) => {
    expect(sqlOf(brackets)).toBe(sqlOf(dotted));
  });

  it.each([
    ["select properties[1] from events", "unsupported_syntax"],
    ["select properties[event] from events", "unsupported_syntax"],
    ["select e['project_id'] from events e", "reserved_field"],
  ])("refuses %s", (query, code) => {
    expect(rejection(query)).toBe(code);
  });
});

describe("compile regressions", () => {
  it("refuses a long field chain fast", () => {
    const started = performance.now();
    expect(rejection(`select properties${".a".repeat(5000)} from events`)).toBe(
      "too_complex",
    );
    expect(performance.now() - started).toBeLessThan(1500);
    expect(sqlOf(`select properties${".a".repeat(30)} from events`)).toContain(
      "json_as_text",
    );
  });

  it.each([
    "select event from events order by 2",
    "select event from events order by 0",
    "select event from events order by -1",
    "select event from events order by -(-1)",
    "select event, count() from events group by grouping sets ((3), ())",
    "select event, count() from events group by event, 7",
  ])("refuses a position that isn't a selected column: %s", (query) => {
    expect(rejection(query)).toBe("syntax_error");
  });

  it.each([
    ["select event from events", "SELECT DISTINCT"],
    ["select event from events order by timestamp limit 3", "SELECT "],
    ["select event from events limit 3", "SELECT "],
    ["select event from events group by event", "SELECT "],
    ["select max(event) from events", "SELECT "],
    ["select n from (select toString(count()) as n from events)", "SELECT "],
    [
      "select n from (select lower(m) as n from (select toString(count()) as m from events))",
      "SELECT ",
    ],
    [
      "select t.n from (select toString(count()) as n from events) as t cross join (select event from events) as e",
      "SELECT ",
    ],
    [
      "with t as (select toString(count()) as n from events) select n from t",
      "WITH ",
    ],
    [
      "select event from events union all select n from (select toString(count()) as n from events)",
      "(SELECT ",
    ],
    [
      "select event from events where 8 in (select n from (select count() as n from events))",
      "SELECT ",
    ],
    [
      "select event from (select event, count() as n from events group by event)",
      "SELECT DISTINCT",
    ],
    [
      "select event from events union all select distinct_id from events",
      "(SELECT DISTINCT",
    ],
  ])("reads each value after IN once: %s", (subquery, start) => {
    const [, inner] = sqlOf(
      `select count() from events where event in (${subquery})`,
    ).split(" IN (");
    expect(inner?.startsWith(start)).toBe(true);
    expect(inner?.includes("DISTINCT")).toBe(start.includes("DISTINCT"));
  });

  it.each([
    "select distinct event from events order by timestamp",
    "select distinct event from events order by lower(distinct_id)",
    "select distinct event from events order by count(event) over (partition by event)",
    "select distinct x from (select event as x, timestamp as n from events) order by n",
    "select count() from (select distinct event from events order by timestamp limit 2)",
  ])("refuses to order DISTINCT rows by something else: %s", (query) => {
    expect(rejection(query)).toBe("unsupported_syntax");
  });

  it.each([
    "with t as (select event, count() as n from events group by event) select distinct event from t order by n desc",
    "select distinct id from sessions order by session_id",
    "select distinct toInt(toFloat(toString(toInt(event)))) from events order by toInt(toFloat(toString(toInt(event))))",
  ])("leaves DISTINCT rows the engine can order alone: %s", (query) => {
    expect(sqlOf(query)).toContain("ORDER BY");
  });

  it.each([
    "select distinct event from (select event, distinct_id, count() as n from events group by event, distinct_id) order by n",
    "select distinct e.event from events as e left join (select event, count() as n from events group by event) as t on t.event = e.event order by t.n",
    "select distinct event from (select event, timestamp as n from events order by timestamp limit 5) order by n",
  ])("refuses DISTINCT rows DuckDB can't order: %s", (query) => {
    const engine = duckDb({ events: "events_v1", identityBuilds: "builds" });
    expect(rejection(query, { engine })).toBe("unsupported_syntax");
  });

  it("refuses aliases that double inside ORDER BY fast", () => {
    const doubled = Array.from(
      { length: 40 },
      (_unused, index) =>
        `${index === 0 ? "time" : `a${index - 1}`} + ${index === 0 ? "time" : `a${index - 1}`} as a${index}`,
    );
    const started = performance.now();
    expect(
      rejection(
        `select ${doubled.join(", ")} from (select toInt(properties.t) as time from events) order by a39 + 1`,
      ),
    ).toBe("too_complex");
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it.each([
    "interval 1 day",
    "INTERVAL 1 DAY",
    "interval '1 day'",
    "toIntervalDay(1)",
  ])("accepts %s like PostHog", (interval) => {
    expect(
      sqlOf(`select count() from events where timestamp > now() - ${interval}`),
    ).toContain("INTERVAL '1 days'");
  });
});

describe("CTE scope in UNION ALL", () => {
  it("shares the first SELECT's WITH with later members, as PostHog's resolver does", () => {
    const sql = sqlOf(
      "with a as (select event from events) select event from a union all select event from a",
    );
    expect(tableReferences(sql, "openhawk_scoped_events")).toBe(2);
    expect(sql.startsWith("WITH")).toBe(true);
  });
});

describe("reader projection", () => {
  const READER_COLUMNS = new Set([
    "project_id",
    "uuid",
    "event",
    "distinct_id",
    "properties",
    "timestamp",
    "received_at",
    "session_id",
    "fingerprint",
    "person_key",
    "process_person",
  ]);

  it.each([
    "select properties.$host, properties.plan, $group_0, $group_2, $session_id, person_id, created_at from events",
    "select properties.$exception_fingerprint, count() from events group by 1",
    "select * from events",
  ])("reads only reader columns: %s", (text) => {
    const { physicalColumns } = compiled(text);
    expect(physicalColumns.filter((name) => !READER_COLUMNS.has(name))).toEqual(
      [],
    );
  });
});

describe("counting a constant", () => {
  it.each(["count('a')", "quantile(0.9)(1)"])(
    "%s uses the same count as count(), because R2 SQL refuses two forms in one query",
    (call) => {
      const counts = sqlOf(`select ${call}, count() from events`).match(
        /\bcount\([^)]*\)/gu,
      );
      expect(new Set(counts)).toEqual(new Set(["count(*)"]));
    },
  );

  it("counts nothing for NULL", () => {
    expect(sqlOf("select count(NULL) from events")).toContain("count(NULL)");
  });
});

describe("a long list of conditions", () => {
  it.each([64, 65, 66, 1000])(
    "stays within R2 SQL's depth limit with %i of them",
    (count) => {
      for (const operator of [" AND ", " OR "]) {
        const terms = Array.from(
          { length: count },
          (_unused, index) => `event != '${index}'`,
        );
        const sql = sqlOf(
          `select count() from events where ${terms.join(operator)}`,
        );
        expect(r2SqlRejection(sql)).toBeUndefined();
        expect(sql.replaceAll(/[()]|"t1"\."|"/gu, "")).toContain(
          terms.join(operator),
        );
      }
    },
  );
});
