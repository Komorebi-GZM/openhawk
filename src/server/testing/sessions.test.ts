import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { compiled, rejection } from "../hawkql/compile/testing.ts";
import { filtersPlaceholder } from "../hawkql/filters.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { runOnStandIn, STAND_IN_PROJECT } from "./query-stand-in.ts";
import { tableReferences } from "./table-references.ts";

beforeAll(() => loadParser());

const NOW = "2026-12-15T12:00:00.000000Z";

const record = (
  index: number,
  event: string,
  session: string | null,
  timestamp: string,
  properties: Record<string, unknown> = {},
): StreamRecord => ({
  project_id: STAND_IN_PROJECT,
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event,
  distinct_id: "d1",
  properties: JSON.stringify(properties),
  timestamp,
  received_at: timestamp,
  kind: "event",
  session_id: session,
  request_index: 0,
});

const S1 = "0193f6d2-7c1e-7abc-8000-0000000000a1";
const S2 = "0193f6d2-7c1e-7abc-8000-0000000000a2";

const RECORDS = [
  record(1, "$pageview", S1, "2026-12-15T10:00:00.000000Z"),
  record(2, "$pageview", S1.toUpperCase(), "2026-12-15T10:00:30.000000Z"),
  record(3, "$pageview", S2, "2026-12-15T11:00:00.000000Z"),
  record(4, "$pageview", null, "2026-12-15T11:30:00.000000Z"),
  record(5, "$pageview", "s3", "2026-12-15T11:40:00.000000Z"),
  record(
    6,
    "$pageview",
    "0193f6d2-7c1e-4abc-8000-0000000000a4",
    "2026-12-15T11:50:00.000000Z",
  ),
];

const firstEventWith = (extra: string) =>
  `select *${extra} from events where uuid = '0193f6d2-7c1e-7000-8000-000000000001'`;

const rowsOf = (query: string) =>
  Effect.map(
    runOnStandIn(query, RECORDS, { env: { now: NOW } }),
    ({ rows }) => rows,
  );

describe("the sessions table", () => {
  it.effect("has one row per UUIDv7 session id, whatever its case", () =>
    Effect.gen(function* test() {
      expect(
        yield* rowsOf(
          "select session_id, $session_duration from sessions order by session_id",
        ),
      ).toEqual([
        [S1, 30],
        [S2, 0],
      ]);
    }),
  );

  it.effect("joins each events reference to its own session", () =>
    Effect.gen(function* test() {
      expect(
        yield* rowsOf(
          `select e1.session.$session_duration, e2.session.$session_duration
           from events e1 join events e2 on e1.distinct_id = e2.distinct_id
           where e1.uuid = '0193f6d2-7c1e-7000-8000-000000000001' and e2.uuid = '0193f6d2-7c1e-7000-8000-000000000003'`,
        ),
      ).toEqual([[30, 0]]);
    }),
  );

  it.effect("gives events without a session the column defaults", () =>
    Effect.gen(function* test() {
      expect(
        yield* rowsOf(
          `select session.session_id, session.$session_duration, session.$is_bounce,
             session.distinct_id, session.$start_timestamp, session.$has_autocapture
           from events order by timestamp`,
        ),
      ).toEqual([
        [S1, 30, false, "d1", "2026-12-15T10:00:00.000000000Z", false],
        [S1, 30, false, "d1", "2026-12-15T10:00:00.000000000Z", false],
        [S2, 0, true, "d1", "2026-12-15T11:00:00.000000000Z", false],
        ["", 0, null, "", "1970-01-01T00:00:00.000000000Z", false],
        ["", 0, null, "", "1970-01-01T00:00:00.000000000Z", false],
        ["", 0, null, "", "1970-01-01T00:00:00.000000000Z", false],
      ]);
    }),
  );

  it.effect("keeps one row per session with LIMIT BY a session field", () =>
    Effect.gen(function* test() {
      expect(
        yield* rowsOf(
          `select event, timestamp from events where $session_id in ('${S1}', '${S2}')
           order by timestamp limit 1 by session.session_id`,
        ),
      ).toEqual([
        ["$pageview", "2026-12-15T10:00:00.000000000Z"],
        ["$pageview", "2026-12-15T11:00:00.000000000Z"],
      ]);
    }),
  );

  it.effect.each([
    [
      "events",
      `select toDateTime('2026-12-25 00:00:00') as timestamp, session.$session_duration
       from events where timestamp > '2026-12-20' and uuid = '0193f6d2-7c1e-7000-8000-000000000001'`,
    ],
    [
      "sessions",
      `select toDateTime('2026-12-25 00:00:00') as $start_timestamp, $session_duration
       from sessions where $start_timestamp > '2026-12-20' and session_id = '${S1}'`,
    ],
  ] as const)(
    "finds the session when a column of %s is renamed to its time field",
    ([, query]) =>
      Effect.gen(function* test() {
        expect((yield* rowsOf(query)).map((row) => row[1])).toEqual([30]);
      }),
  );

  it.effect.each(["timestamp", "Timestamp"])(
    "finds the session when a property is renamed to %s",
    (name) =>
      Effect.gen(function* test() {
        const { rows } = yield* runOnStandIn(
          `select properties.timestamp as ${name}, session.session_id
           from events where ${name} > '2026-12-20'`,
          [
            record(1, "$pageview", S1, "2026-12-15T10:00:00.000000Z", {
              timestamp: "2026-12-25",
            }),
          ],
          { env: { now: NOW } },
        );
        expect(rows).toEqual([["2026-12-25", S1]]);
      }),
  );

  it.effect("leaves the joined session out of events.*", () =>
    Effect.gen(function* test() {
      const [plain] = yield* rowsOf(firstEventWith(""));
      const [joined] = yield* rowsOf(
        firstEventWith(", session.$session_duration"),
      );
      expect(joined).toEqual([...(plain ?? []), 30]);
    }),
  );

  it.effect("averages and compares $is_bounce like a number", () =>
    Effect.gen(function* test() {
      expect(
        yield* rowsOf(
          "select avg($is_bounce), countIf($is_bounce = 1), sum($is_bounce) from sessions",
        ),
      ).toEqual([[0.5, 1, 1]]);
    }),
  );

  it("reads events three days either side of the session time range", () => {
    expect(
      compiled(
        "select count() from sessions where $start_timestamp > now() - interval 1 day",
      ).range,
    ).toEqual({ lower: "2026-12-11T12:00:00.000Z" });
    expect(
      compiled(
        `select session.$session_duration from events
         where timestamp > now() - interval 1 day and timestamp < now()`,
      ).range,
    ).toEqual({
      lower: "2026-12-11T12:00:00.000Z",
      upper: "2026-12-18T12:00:00.000Z",
    });
  });

  it.effect(
    "counts a retried event once, even when it lands on another day",
    () =>
      Effect.gen(function* test() {
        const retried = record(
          1,
          "$pageview",
          S1,
          "2026-12-14T23:59:59.000000Z",
        );
        const { rows } = yield* runOnStandIn(
          "select $pageview_count from sessions",
          [
            retried,
            { ...retried, timestamp: "2026-12-15T00:00:01.000000Z" },
            record(2, "$pageview", S1, "2026-12-15T00:00:02.000000Z"),
          ],
          { env: { now: NOW } },
        );
        expect(rows).toEqual([[2]]);
      }),
  );

  it.effect("takes entry and exit values from pages before other events", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "select $entry_utm_source, $entry_current_url, $end_current_url from sessions",
        [
          record(1, "$autocapture", S1, "2026-12-15T10:00:00.000000Z", {
            utm_source: "click",
            $current_url: "https://a.test/click",
          }),
          record(2, "$pageview", S1, "2026-12-15T10:00:01.000000Z", {
            utm_source: "page",
            $current_url: "https://a.test/first",
          }),
          record(3, "$pageview", S1, "2026-12-15T10:00:02.000000Z", {
            $current_url: "https://a.test/last",
          }),
          record(4, "$autocapture", S1, "2026-12-15T10:00:03.000000Z", {
            $current_url: "https://a.test/late-click",
          }),
        ],
        { env: { now: NOW } },
      );
      expect(rows).toEqual([
        ["page", "https://a.test/first", "https://a.test/last"],
      ]);
    }),
  );

  it.effect("counts whole seconds crossed for duration and bounce", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "select session_id, $session_duration, $is_bounce from sessions order by session_id",
        [
          record(1, "$pageview", S1, "2026-12-15T10:00:00.000000Z"),
          record(2, "$pageleave", S1, "2026-12-15T10:00:09.999000Z"),
          record(3, "$pageview", S2, "2026-12-15T10:00:00.900000Z"),
          record(4, "$pageleave", S2, "2026-12-15T10:00:10.100000Z"),
        ],
        { env: { now: NOW } },
      );
      expect(rows).toEqual([
        [S1, 9, true],
        [S2, 10, false],
      ]);
    }),
  );

  it.effect("applies {filters} to $start_timestamp on sessions", () =>
    Effect.gen(function* test() {
      const params = new Map([
        [
          "filters",
          filtersPlaceholder(
            { dateRange: { date_from: "-1d" } },
            { now: NOW, timezone: "UTC" },
          ),
        ],
      ]);
      const query = "select count() from sessions where {filters}";
      const { rows } = yield* runOnStandIn(
        query,
        [
          record(1, "$pageview", S1, "2026-12-13T10:00:00.000000Z"),
          record(2, "$pageview", S2, "2026-12-15T10:00:00.000000Z"),
        ],
        { env: { now: NOW, params } },
      );
      expect(rows).toEqual([[1]]);
      expect(compiled(query, { params }).range).toEqual({
        lower: "2026-12-11T00:00:00.000Z",
        upper: "2026-12-19T00:00:00.000Z",
      });
    }),
  );

  it.effect("reads events.session inside a JOIN condition", () =>
    Effect.gen(function* test() {
      expect(
        yield* rowsOf(
          `select s.session_id, s.$session_duration
           from events e join sessions s on e.session.id = s.id
           order by e.timestamp`,
        ),
      ).toEqual([
        [S1, 30],
        [S1, 30],
        [S2, 0],
      ]);
    }),
  );

  it.effect("reads a relation aliased session as that relation", () =>
    Effect.gen(function* test() {
      expect(
        yield* rowsOf(
          `with sessions as (select 7 as id)
           select session.id from events e cross join sessions session
           where e.uuid = '0193f6d2-7c1e-7000-8000-000000000001'`,
        ),
      ).toEqual([[7]]);
    }),
  );

  it.effect("keeps the literal text null and empty text in entry columns", () =>
    Effect.gen(function* test() {
      const { rows } = yield* runOnStandIn(
        "select $entry_utm_source, $entry_current_url from sessions",
        [
          record(1, "$pageview", S1, "2026-12-15T10:00:00.000000Z", {
            utm_source: "null",
            $current_url: "",
          }),
        ],
        { env: { now: NOW } },
      );
      expect(rows).toEqual([["null", ""]]);
    }),
  );

  it("refuses PostHog sessions columns that OpenHawk doesn't compute", () => {
    expect(rejection("select $channel_type from sessions")).toBe(
      "unsupported_field",
    );
    expect(rejection("select session.$hosts from events")).toBe(
      "unsupported_field",
    );
  });

  it("asks which events reference an unqualified session belongs to", () => {
    expect(
      rejection(
        "select session.id from events e1 join events e2 on e1.uuid = e2.uuid",
      ),
    ).toBe("ambiguous_field");
  });

  it("lets a CTE named sessions shadow the table", () => {
    const { sql } = compiled(
      "with sessions as (select 1 as a) select a from sessions",
    );
    expect(tableReferences(sql, "openhawk_scoped_events")).toBe(0);
    expect(
      rejection(
        "with sessions as (select 1 as a) select session.id from events",
      ),
    ).toBe("unsupported_syntax");
  });

  it("leaves PostHog's asterisk exclusions out of sessions.*", () => {
    const labels = compiled("select * from sessions").columns.map(
      (column) => column.label,
    );
    expect(labels).toContain("$session_duration");
    for (const excluded of [
      "id",
      "duration",
      "$exit_current_url",
      "$entry_gclid",
      "$entry_gad_source",
      "$has_autocapture",
      "$page_screen_count_up_to",
    ]) {
      expect(labels).not.toContain(excluded);
    }
    expect(compiled("select id, duration from sessions").columns).toHaveLength(
      2,
    );
  });
});

describe("session time filters in joins", () => {
  it.effect.each([
    [
      "leaves out a LEFT JOINed session that started after the filter",
      `select e.event from events as e left join sessions as s on e.$session_id = s.session_id
       where s.$start_timestamp < '2026-12-10'`,
      [],
    ],
    [
      "keeps the time filters of two aliases that differ only in case apart",
      `select E.session.session_id from events as e join events as E on e.distinct_id = E.distinct_id
       where e.timestamp >= '2026-12-15' and E.event = 'signup'`,
      [[S2]],
    ],
  ] as const)("%s", ([, query, expected]) =>
    Effect.gen(function* () {
      const { rows } = yield* runOnStandIn(
        query,
        [
          record(1, "$pageview", S1, "2026-12-15T10:00:00.000000Z"),
          record(2, "signup", S2, "2026-12-11T10:00:00.000000Z"),
        ],
        { env: { now: NOW } },
      );
      expect(rows).toEqual(expected);
    }),
  );
});
