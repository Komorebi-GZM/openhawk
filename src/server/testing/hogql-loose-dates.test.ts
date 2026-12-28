import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import type { PropertyType } from "../../property-types/property-types.ts";
import { EMPTY_LAYOUT } from "../hawkql/compile/index.ts";
import { runInMemory } from "./duckdb-memory.ts";
import { values } from "./hogql-values.ts";
import { runOnStandIn } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const propertyTypes = new Map<string, PropertyType>([["x", "DateTime"]]);
const env = { layout: { ...EMPTY_LAYOUT, propertyTypes } };
const QUERY = "select properties.x from events";

describe.each([
  ["R2 SQL's stand-in", runOnStandIn],
  ["DuckDB", runInMemory],
] as const)("dates in other forms on %s", (_name, run) => {
  it.effect.each([
    ["12/15/2026", "2026-12-15T00:00:00"],
    ["15/12/2026", "2026-12-15T00:00:00"],
    ["05/12/2026", "2026-12-05T00:00:00"],
    ["23/10/2025 12:12:57", "2025-10-23T12:12:57"],
    ["12-15-2026 3:05 PM", "2026-12-15T15:05:00"],
    ["12/15/2026 12:05:09 AM", "2026-12-15T00:05:09"],
    ["12/15/2026 12:05:09 PM", "2026-12-15T12:05:09"],
    ["2026-1-5", "2026-01-05T00:00:00"],
    ["2026/1/15 9:30", "2026-01-15T09:30:00"],
    ["2026/12-15", "2026-12-15T00:00:00"],
    ["2026-12-15 10:20:30 PM", "2026-12-15T22:20:30"],
    ["2026-12-15 10:20:30 utc", "2026-12-15T10:20:30"],
    ["Tue 2026-12-15", "2026-12-15T00:00:00"],
    ["Dec 15, 2026", "2026-12-15T00:00:00"],
    ["december 5 2026 23:59:59.5", "2026-12-05T23:59:59.5"],
    ["Tuesday, Dec 15, 2026", "2026-12-15T00:00:00"],
    ["5 May 2026 10:20:30 PM", "2026-05-05T22:20:30"],
    ["Tue, 1 Jul 2003 10:52:37 +0200", "2003-07-01T08:52:37"],
    ["Sat, 18 Aug 2025 07:22:16 GMT", "2025-08-18T07:22:16"],
    ["2026-12-15", "2026-12-15T00:00:00"],
    ["31/02/2026", null],
    ["12/15/26", null],
    ["Dec 15", null],
    ["utc May 5 2026", null],
    ["2026-12-15 13:00 PM", null],
    ["buy May 5 2026", null],
    ["192.168.1.1", null],
    ["soon", null],
  ] as const)("%s is %s", ([text, expected]) =>
    Effect.gen(function* () {
      const { rows } = yield* run(QUERY, values("x", [text]), { env });
      const [[time] = []] = rows;
      expect(
        typeof time === "string" ? time.replace(/(?:\.0+|0+)?Z$/u, "") : time,
      ).toBe(expected);
    }),
  );

  it.effect("read a date without an offset on the project's clock", () =>
    Effect.gen(function* () {
      const { rows } = yield* run(QUERY, values("x", ["Dec 15, 2026"]), {
        env: { ...env, timezone: "America/New_York" },
      });
      expect(String(rows[0]?.[0])).toMatch(/^2026-12-15T05:00:00/u);
    }),
  );
});
