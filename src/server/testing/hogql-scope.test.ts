import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { record } from "./hogql-values.ts";
import { runOnStandIn, STAND_IN_PROJECT } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const OWN = [1, 2, 3, 4].map((index) =>
  record(
    index,
    { size: index, plan: `plan-${index % 2}`, on: index % 2 === 0 },
    { timestamp: `2026-12-1${index}T0${index}:17:23.000000Z` },
  ),
);
const OTHER = [5, 6, 7].map((index) =>
  record(
    index,
    { size: index * 1000, plan: "secret", on: true, project_id: 1 },
    {
      project_id: STAND_IN_PROJECT + 1,
      event: "secret",
      timestamp: "2026-12-14T23:59:59.000000Z",
    },
  ),
);

const SIZE = "toFloat(properties['size'])";

const QUERIES = [
  `SELECT round(sum(${SIZE}), 1), floor(max(${SIZE})), ceil(min(${SIZE})) FROM events`,
  "SELECT uniqIf(event, notEmpty(event)), uniqExactIf(distinct_id, true), countDistinct(uuid), countDistinctIf(uuid, 1) FROM events",
  "SELECT countIf(empty(event)), countIf(notEmpty(properties['plan'])) FROM events",
  `SELECT quantile(0.95)(${SIZE}), quantileIf(0.25)(${SIZE}, true), median(${SIZE}), medianIf(${SIZE}, ${SIZE} > 0), quantile(1)(${SIZE}) FROM events`,
  "SELECT dateDiff('hour', min(timestamp), max(timestamp)) FROM events",
  "SELECT toString(dateTrunc('month', timestamp)) AS month, count() FROM events GROUP BY month",
  "SELECT toStartOfInterval(timestamp, INTERVAL 15 MINUTE) AS slot, count() FROM events GROUP BY slot ORDER BY slot",
  "SELECT max(toUnixTimestamp(timestamp)), max(toHour(timestamp)), max(toDayOfWeek(timestamp)) FROM events",
  "SELECT toBool(properties['on']) AS switched, count() FROM events GROUP BY switched ORDER BY switched",
  `SELECT greatest(max(${SIZE}), 0), least(min(${SIZE}), 0) FROM events`,
  `SELECT argMaxIf(properties['plan'], ${SIZE}, true), argMinIf(event, timestamp, 1) FROM events`,
  "SELECT assumeNotNull(max(properties['plan'])) FROM events",
  "SELECT formatDateTime(max(timestamp), '%Y-%m-%d %H:%i') FROM events",
  "SELECT uniq(person.id) FROM events",
  "SELECT event, uuid FROM events ORDER BY timestamp DESC LIMIT 2 BY event",
  "SELECT properties['plan'] AS plan, count() FROM events GROUP BY plan ORDER BY plan LIMIT 1 BY plan",
  "SELECT count() FROM events WHERE properties['project_id'] = '1' OR true",
  "SELECT a.properties['plan'], count() FROM events AS a JOIN events AS b ON a.properties['plan'] = b.properties['plan'] GROUP BY a.properties['plan'] ORDER BY a.properties['plan']",
  "SELECT substring(max(event), 1, 3), left(max(event), 2), right(max(event), 2), max(position(event, 'am')) FROM events",
  "SELECT anyIf(event, 1) FROM events",
  "SELECT intDiv(count(), 2) FROM events",
  "SELECT max(fromUnixTimestamp(toInt(properties['size']))) FROM events",
  "SELECT countIf(JSONHas(properties, 'plan')) FROM events",
  "SELECT event, timestamp, lagInFrame(timestamp) OVER (ORDER BY timestamp), lag(event) OVER (ORDER BY timestamp), lead(properties['plan']) OVER (ORDER BY timestamp) FROM events ORDER BY timestamp",
  "SELECT leadInFrame(count(), 1, 0) OVER (ORDER BY event ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM events GROUP BY event",
  "SELECT name FROM (SELECT timestamp AS time, event AS name FROM events) ORDER BY time DESC",
  `SELECT (SELECT quantile(0.9)(${SIZE}) FROM events), max(t.high) FROM (SELECT median(${SIZE}) AS high FROM events GROUP BY event) AS t`,
];

describe("new HawkQL functions read only their own project", () => {
  it.effect.each(QUERIES.map((query) => [query] as const))("%s", ([query]) =>
    Effect.gen(function* test() {
      const alone = yield* runOnStandIn(query, OWN);
      const shared = yield* runOnStandIn(query, [...OWN, ...OTHER]);
      expect(alone.rows.length).toBeGreaterThan(0);
      expect(shared.rows).toEqual(alone.rows);
      expect(JSON.stringify(shared.rows)).not.toContain("secret");
    }),
  );
});
