import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { LAKE_EVENTS } from "../../cloud/lake/lake.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import { eventQuery, issueQuery } from "../api/basin-events.ts";
import { sessionQuery } from "../api/recording-page.ts";
import {
  identityScans,
  r2SqlScanBudget,
  scanBudget,
  unboundedWindowOperators,
} from "../testing/basin-scan-budget.ts";
import { standInLake } from "../testing/identity-build.ts";
import { tableReferences } from "../testing/table-references.ts";
import { scopedEvents } from "./basin-reader.ts";

const BUILD = "0f8fad5b-d9cb-469f-a165-70867728950e";
const policy = {
  distinct_id: null,
  cutoff: null,
  floor: "2000-01-01T00:00:00.000000Z",
  days: 30,
  expired: null,
  incarnation: "v1",
};
const pin = {
  id: BUILD,
  batch: 0,
  rows: 3,
  checksum: 7,
  base: { rows: 3, checksum: 7 },
};

const SHAPES = {
  one: "SELECT count(*) AS n FROM events",
  two: "SELECT count(*) AS n FROM events a JOIN events b ON a.uuid = b.uuid",
  three:
    "SELECT count(*) AS n FROM events a JOIN events b ON a.uuid = b.uuid JOIN events c ON c.uuid = a.uuid",
  "user window": "SELECT uuid, count(*) OVER () AS n FROM events",
  "cte twice":
    "WITH e AS (SELECT uuid FROM events) SELECT count(*) AS n FROM e x JOIN e y ON x.uuid = y.uuid",
  "in subquery":
    "SELECT count(*) AS n FROM events WHERE uuid IN (SELECT uuid FROM events WHERE event = 'x')",
  funnel:
    "SELECT count(DISTINCT CASE WHEN event = 'signup' THEN person_key END) AS signups, count(DISTINCT CASE WHEN event = 'paid' THEN person_key END) AS paid FROM events",
};

const batchedSql = (query: string) =>
  scopedEvents(1, [policy], query, {
    personKeys: [],
    build: { ...pin, batch: 3 },
  });
const scopedOperators = (query: string) =>
  unboundedWindowOperators(
    `WITH events AS (SELECT uuid, count(*) OVER () AS w FROM ${LAKE_EVENTS})\n${query.replace(/^\s*with\b/iu, ", ")}`,
  );

describe("Basin scan budget (40015)", () => {
  it("counts unbounded window operators per planned events reference", () => {
    const operators = Object.fromEntries(
      Object.entries(SHAPES).map(([shape, query]) => [
        shape,
        [
          scopedEvents(1, [policy], query, { personKeys: [] }),
          scopedEvents(1, [policy], query, { personKeys: [], build: pin }),
          scopedEvents(1, [policy], query, {
            personKeys: [],
            build: { ...pin, batch: 3 },
          }),
        ].map((sql) => unboundedWindowOperators(sql)),
      ]),
    );
    expect(operators).toEqual({
      one: [0, 0, 0],
      two: [0, 0, 0],
      three: [0, 0, 0],
      "user window": [1, 1, 1],
      "cte twice": [0, 0, 0],
      "in subquery": [0, 0, 0],
      funnel: [0, 0, 0],
    });
    expect(
      (["one", "two", "three"] as const).map((shape) => [
        unboundedWindowOperators(batchedSql(SHAPES[shape])),
        identityScans(batchedSql(SHAPES[shape])),
      ]),
    ).toEqual([
      [0, 4],
      [0, 8],
      [0, 12],
    ]);
  });

  it("ranks events only within a partition, which Basin can spread out and filter early", () => {
    for (const build of [pin, { ...pin, batch: 3 }]) {
      for (const query of Object.values({ ...SHAPES, "user window": "" })) {
        const sql = scopedEvents(1, [policy], query, { personKeys: [], build });
        expect(sql).toContain("OVER (PARTITION BY project_id");
        expect(sql).not.toMatch(/OVER \(\s*ORDER BY/u);
      }
    }
  });

  it("refuses like Basin (a diagnostic fit): operators x identity scans x pin rows over 70M, with the live message", () => {
    const two = scopedEvents(
      1,
      [policy],
      "SELECT count(*) OVER () AS n, min(a.event) OVER (PARTITION BY a.uuid) AS x, max(b.event) OVER (PARTITION BY b.uuid) AS y FROM events a JOIN events b ON a.uuid = b.uuid JOIN events c ON c.uuid = a.uuid",
      { personKeys: [], build: pin },
    );
    expect(r2SqlScanBudget(two)).toBe(
      "scan budget exceeded: scanning too much data for 3 unbounded window operators. Reduce data with WHERE clauses",
    );
    expect(
      r2SqlScanBudget(
        scopedEvents(1, [policy], SHAPES.one, { personKeys: [], build: pin }),
      ),
    ).toBeUndefined();
    expect(
      r2SqlScanBudget(
        scopedEvents(1, [policy], SHAPES.two, { personKeys: [] }),
      ),
    ).toBeUndefined();
    const refused = (query: string, rows: number, batch: number) => {
      scanBudget.pinRows = rows;
      try {
        return (
          r2SqlScanBudget(
            scopedEvents(1, [policy], query, {
              personKeys: [],
              build: { ...pin, batch },
            }),
          ) !== undefined
        );
      } finally {
        scanBudget.pinRows = 10_000_001;
      }
    };
    expect(
      Object.fromEntries(
        (["one", "two", "three"] as const).map((shape) => [
          shape,
          [
            refused(SHAPES[shape], 10_000_001, 0),
            refused(SHAPES[shape], 20_003_005, 3),
          ],
        ]),
      ),
    ).toEqual({
      one: [false, false],
      two: [false, false],
      three: [false, false],
    });
    const oldBatched =
      "SELECT x FROM (SELECT max(c) OVER (PARTITION BY d) AS x, count(*) OVER () AS r, min(v) OVER (PARTITION BY e) AS m FROM identity.identity_state) AS t";
    expect(unboundedWindowOperators(oldBatched)).toBe(3);
    scanBudget.pinRows = 20_003_005;
    try {
      expect(r2SqlScanBudget(oldBatched)).toBeUndefined();
      scanBudget.operatorRows = 60_000_000;
      expect(r2SqlScanBudget(oldBatched)).toBeDefined();
    } finally {
      scanBudget.operatorRows = 70_000_000;
      scanBudget.pinRows = 10_000_001;
    }
    scanBudget.pinRows = 3;
    try {
      expect(r2SqlScanBudget(two)).toBeUndefined();
    } finally {
      scanBudget.pinRows = 10_000_001;
    }
    const lake = standInLake();
    try {
      expect(() => lake.query(two)).toThrow(
        /over its scan budget: scan budget exceeded/u,
      );
      scanBudget.enforce = false;
      expect(r2SqlScanBudget(two)).toBeUndefined();
    } finally {
      scanBudget.enforce = true;
      lake.close();
    }
    expect({
      nested: scopedOperators(
        "WITH daily AS (SELECT uuid FROM events) SELECT count(*) AS n FROM daily d WHERE EXISTS (WITH daily AS (SELECT 1 AS n) SELECT 1 FROM daily)",
      ),
      renamed: scopedOperators(
        "WITH daily AS (SELECT uuid FROM events) SELECT count(*) AS n FROM daily d WHERE EXISTS (WITH x AS (SELECT 1 AS n) SELECT 1 FROM x)",
      ),
      "inner cte twice": scopedOperators(
        "SELECT count(*) AS n FROM (WITH e AS (SELECT uuid FROM events) SELECT x.uuid FROM e x JOIN e y ON x.uuid = y.uuid) AS t",
      ),
      "inner shadow reads events": scopedOperators(
        "WITH e AS (SELECT 1 AS n) SELECT n FROM e WHERE EXISTS (WITH e AS (SELECT uuid FROM events) SELECT 1 FROM e x JOIN e y ON x.uuid = y.uuid)",
      ),
      unused: scopedOperators(
        "WITH e AS (SELECT uuid FROM events) SELECT count(*) AS n FROM events",
      ),
    }).toEqual({
      nested: 1,
      renamed: 1,
      "inner cte twice": 2,
      "inner shadow reads events": 2,
      unused: 1,
    });
    const running =
      "SELECT sum(x) OVER (ORDER BY b ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS s FROM events";
    expect(unboundedWindowOperators(running)).toBe(1);
    scanBudget.countRunning = false;
    try {
      expect(unboundedWindowOperators(running)).toBe(0);
    } finally {
      scanBudget.countRunning = true;
    }
    expect(unboundedWindowOperators("SELECT 'OVER ()' AS x FROM events")).toBe(
      0,
    );
    expect(
      unboundedWindowOperators(
        "SELECT row_number() OVER (PARTITION BY a ORDER BY b) AS r FROM events",
      ),
    ).toBe(0);
    expect(
      unboundedWindowOperators(
        "SELECT sum(x) OVER (ORDER BY b ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS s FROM events",
      ),
    ).toBe(1);
    expect(
      unboundedWindowOperators(
        "SELECT count(*) OVER () AS a, sum(x) OVER () AS b, max(x) OVER (PARTITION BY y) AS c FROM events",
      ),
    ).toBe(2);
  });

  it.effect("counts the events references the planner reads", () =>
    Effect.gen(function* test() {
      yield* loadParser();
      const references = Object.fromEntries(
        Object.entries(SHAPES).map(([shape, query]) => [
          shape,
          tableReferences(query, "events"),
        ]),
      );
      expect(references).toEqual({
        one: 1,
        two: 2,
        three: 2,
        "user window": 1,
        "cte twice": 2,
        "in subquery": 2,
        funnel: 1,
      });
      const cases: Record<string, [string, number]> = {
        nested: [
          "WITH daily AS (SELECT uuid FROM events) SELECT count(*) AS n FROM daily d WHERE EXISTS (WITH daily AS (SELECT 1 AS n) SELECT 1 FROM daily)",
          1,
        ],
        "shadowed in a subquery": [
          "WITH e AS (SELECT uuid FROM events) SELECT count(*) AS n FROM e WHERE uuid IN (WITH e AS (SELECT 'x' AS uuid) SELECT uuid FROM e)",
          1,
        ],
        "shadowed in a set arm": [
          "WITH e AS (SELECT uuid FROM events) SELECT uuid FROM e UNION ALL (WITH e AS (SELECT 'x' AS uuid) SELECT uuid FROM e)",
          1,
        ],
        "shadow that reads events": [
          "WITH e AS (SELECT 1 AS n) SELECT n FROM e WHERE EXISTS (WITH e AS (SELECT uuid FROM events) SELECT 1 FROM e)",
          1,
        ],
        "cte referenced twice": [
          "WITH e AS (SELECT uuid FROM events) SELECT count(*) AS n FROM e x JOIN e y ON x.uuid = y.uuid",
          2,
        ],
        transitive: [
          "WITH e AS (SELECT uuid FROM events), f AS (SELECT uuid FROM e) SELECT count(*) AS n FROM f a JOIN f b ON a.uuid = b.uuid",
          2,
        ],
        "transitive once": [
          "WITH e AS (SELECT uuid FROM events), f AS (SELECT uuid FROM e) SELECT count(*) AS n FROM f",
          1,
        ],
        "sibling sees only earlier": [
          "WITH f AS (SELECT 1 AS n FROM e), e AS (SELECT uuid FROM events) SELECT count(*) AS n FROM f, e",
          1,
        ],
        "unused cte": ["WITH e AS (SELECT uuid FROM events) SELECT 1 AS n", 0],
        "events in a set arm": [
          "SELECT uuid FROM events UNION SELECT uuid FROM events",
          2,
        ],
        "exists over events": [
          "SELECT count(*) AS n FROM events a WHERE EXISTS (SELECT 1 FROM events b WHERE b.uuid = a.uuid)",
          2,
        ],
        recursive: [
          "WITH RECURSIVE r AS (SELECT uuid FROM events UNION ALL SELECT uuid FROM r) SELECT count(*) AS n FROM r",
          2,
        ],
        "recursive without events": [
          "WITH RECURSIVE r AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT count(*) AS n FROM r, events",
          1,
        ],
        "string literal": ["SELECT 'events' AS events FROM events", 1],
        unparsable: ["SELECT FROM WHERE", 2],
      };
      expect(
        Object.fromEntries(
          Object.entries(cases).map(([name, [query]]) => [
            name,
            tableReferences(query, "events"),
          ]),
        ),
      ).toEqual(
        Object.fromEntries(
          Object.entries(cases).map(([name, [, count]]) => [name, count]),
        ),
      );
      const page = {
        projectId: 1,
        before: "2026-12-07T00:00:00.000Z",
        after: "2026-12-01T00:00:00.000Z",
        event: "$pageview",
        distinctId: "d",
        personPk: null,
        personUuid: null,
        includePerson: true,
        propertyKeys: null,
        cursor: null,
        limit: 10,
        offset: 0,
      };
      for (const query of [
        eventQuery(page),
        "SELECT uuid,event,distinct_id,properties,timestamp FROM events\n WHERE event = '$exception' AND fingerprint = 'fp'\n ORDER BY timestamp DESC, uuid LIMIT 10 OFFSET 0",
        "SELECT event AS key, count(*) AS n FROM events WHERE timestamp >= CAST('2026-12-01T00:00:00.000Z' AS TIMESTAMP) GROUP BY event ORDER BY n DESC, event LIMIT 10",
        issueQuery({}),
        issueQuery({ lower: "2026-12-01T00:00:00.000Z" }, "fp'1"),
        sessionQuery({
          events: ["$pageview", null],
          eventsFrom: "2026-12-01T00:00:00.000Z",
          eventsTo: null,
          now: "2026-12-07T00:00:00.000Z",
          operand: "OR",
        }),
      ]) {
        expect(tableReferences(query, "events")).toBe(1);
        expect([
          query.slice(0, 40),
          unboundedWindowOperators(
            scopedEvents(1, [policy], query, { personKeys: [], build: pin }),
          ),
        ]).toEqual([
          query.slice(0, 40),
          query.includes("PARTITION BY fingerprint") ? 1 : 0,
        ]);
      }
    }),
  );
});
