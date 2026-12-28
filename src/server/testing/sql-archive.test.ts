import { beforeAll, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient } from "effect/http";

import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { runLakeQuery } from "../../cloud/lake/lake-sql.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import { compiled } from "../hawkql/compile/testing.ts";
import { scopedAs } from "../storage/basin-scope.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { issueArchive } from "./issue-archive.ts";
import { hawkqlSyntax, sample } from "./sql-archive.ts";

beforeAll(() => loadParser());

const run = (
  text: string,
  count: number,
  extra: readonly StreamRecord[] = [],
) => {
  const { sql } = compiled(text);
  expect(checkLakeQuery(sql, "compiled")).toBeUndefined();
  const rows = Array.from({ length: count }, (_unused, index) =>
    sample(1, index),
  );
  rows.push(sample(2, 1), ...extra);
  const { lake, client } = issueArchive(rows, hawkqlSyntax);
  const scoped = scopedAs("openhawk_scoped_events")(
    1,
    [
      {
        floor: "2026-01-01T00:00:00.000000Z",
        expired: null,
        days: 365,
        distinct_id: null,
        cutoff: null,
        incarnation: "1",
      },
    ],
    sql,
  );
  return runLakeQuery(lake, scoped).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
  );
};

it.effect("preserves chart columns with no rows in the requested project", () =>
  Effect.gen(function* test() {
    const daily = yield* run(
      "select toDate(timestamp) as day, count() as events from events where timestamp > now() - interval 7 day group by day order by day limit 2",
      0,
    );
    expect(daily.columns).toEqual(["c0", "c1", "_p0", "_p1", "_n"]);
    expect(daily.rows).toEqual([]);
    const distinct = yield* run(
      "select toDate(timestamp) as day, count(distinct distinct_id) as users from events group by day order by day limit 2",
      2,
    );
    expect(distinct.rows).toEqual([
      { c0: "2026-12-07", c1: 1, _p0: 1, _p1: 1, _n: 2 },
    ]);
  }),
);
it.effect("checks the sentinel and exact scope", () =>
  Effect.gen(function* test() {
    const sentinel = yield* run("select uuid from events", 500);
    expect(sentinel.rows).toHaveLength(101);
    const result = yield* run(
      "select event, properties.secret, 1 as num, null as missing_value from events",
      1,
    );
    expect(result.rows).toEqual([
      {
        c0: "event-p1",
        c1: "p1",
        c2: 1,
        c3: null,
        _p0: 1,
        _p1: 1,
        _n: 1,
      },
    ]);
  }),
);

const grouped = (index: number, properties: object): StreamRecord => ({
  ...sample(1, index),
  properties: JSON.stringify(properties),
});

it.effect(
  "reads $group_N from $groups by the project's mapping, except on personless events (the JSON boolean false only)",
  () =>
    Effect.gen(function* test() {
      const result = yield* run(
        "select $group_0, properties.$group_0, $group_1 from events order by uuid",
        0,
        [
          grouped(1, { $groups: { organization: "acme", team: "core" } }),
          grouped(2, {
            $groups: { organization: "acme" },
            $process_person_profile: false,
          }),
          grouped(3, { $group_0: "stored", $groups: { organization: "acme" } }),
          grouped(4, { $group_0: "stored", $process_person_profile: false }),
          grouped(5, {
            $groups: { organization: "acme" },
            $process_person_profile: "false",
          }),
        ],
      );
      expect(result.rows.map(({ c0, c1, c2 }) => [c0, c1, c2])).toEqual([
        ["acme", "acme", "core"],
        ["", null, ""],
        ["acme", "acme", ""],
        ["stored", "stored", ""],
        ["acme", "acme", ""],
      ]);
    }),
);
