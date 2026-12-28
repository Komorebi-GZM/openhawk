import { beforeAll, describe, expect, it } from "@effect/vitest";

import { drillOf } from "../../client/panels/drill.ts";
import { TEMPLATES } from "../../client/panels/templates.ts";
import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import { recordingWindow } from "../../shared/recordings-by-day.ts";
import { DEFAULT_INSIGHTS } from "../api/insight-query.ts";
import { tableReferences } from "../testing/table-references.ts";
import { compiled } from "./compile/testing.ts";
import { filtersPlaceholder } from "./filters.ts";

beforeAll(() => loadParser());

const TIMEZONES = ["UTC", "America/New_York", "Australia/Adelaide"];

const builtIn = [
  ...TEMPLATES.flatMap(({ kind, build }) =>
    [7, 30, 90].map((days) => ({
      name: `${kind} (${days} days)`,
      query: build({ days, event: "$pageview" }),
    })),
  ),
  ...DEFAULT_INSIGHTS,
].flatMap(({ name, query }) =>
  query.kind === "DataVisualizationNode"
    ? [{ name, source: query.source }]
    : [],
);

const recordings = builtIn.filter(
  ({ source }) => recordingWindow(source.query) !== undefined,
);

describe("built-in dashboards on HawkQL", () => {
  it.each(
    builtIn
      .filter((each) => !recordings.includes(each))
      .flatMap((each) => TIMEZONES.map((timezone) => ({ ...each, timezone }))),
  )(
    "$name compiles to SQL the lake checker accepts in $timezone",
    ({ source, timezone }) => {
      const now = "2026-12-15T12:00:00.000000Z";
      const { sql } = compiled(source.query, {
        now,
        timezone,
        params: new Map([
          ["filters", filtersPlaceholder(source.filters, { now, timezone })],
        ]),
      });
      expect(tableReferences(sql, "openhawk_scoped_events")).toBe(1);
      expect(checkLakeQuery(sql, "compiled")).toBeUndefined();
    },
  );

  it.each(
    TEMPLATES.flatMap(({ kind, build }) => {
      const drill = drillOf(build({ days: 7, event: "it's" }));
      return drill?.to === "/project/$projectId/sql"
        ? TIMEZONES.map((timezone) => ({ kind, sql: drill.q, timezone }))
        : [];
    }),
  )(
    "the SQL page can run the query behind $kind in $timezone",
    ({ sql, timezone }) => {
      const now = "2026-12-15T12:00:00.000000Z";
      expect(
        checkLakeQuery(compiled(sql, { now, timezone }).sql, "compiled"),
      ).toBeUndefined();
    },
  );

  it("keeps the recordings chart on its fixed Postgres query", () => {
    expect(recordings).toHaveLength(3);
  });
});
