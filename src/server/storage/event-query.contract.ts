import { expect, it } from "@effect/vitest";
import type { Scope } from "effect";
import { Effect } from "effect";

import { normalizeLakeTimestamp } from "../../cloud/lake/lake-timestamp.ts";
import { UTC_CLOCK } from "../../event-counts/clock.ts";
import type { Clock } from "../../event-counts/clock.ts";
import type { EventCountsBy } from "../../event-counts/event-counts.ts";
import { eventQuery, issueQuery } from "../api/basin-events.ts";
import { conditionsOf } from "../api/issue-search-conditions.ts";
import { sessionQuery } from "../api/recording-page.ts";
import { scopedCountQuery } from "../api/trends.ts";
import type { ScopeOptions } from "./basin-scope.ts";
import { scopedIn } from "./basin-scope.ts";
import type { EventQuery } from "./event-query.ts";
import { QueryResultTooLarge, QueryUnavailable } from "./event-query.ts";
import type { IdentityBuildRow } from "./identity-build.ts";
import { aliasRows, buildProbe, sentinelRow } from "./identity-build.ts";
import type { StreamRecord } from "./stream-record.ts";

export interface OpenedEvents {
  readonly query: EventQuery["Service"];
  readonly project: number;
}

export type OpenEvents = (
  records: readonly StreamRecord[],
  builds?: readonly IdentityBuildRow[],
) => Effect.Effect<OpenedEvents, never, Scope.Scope>;

const PROJECT = 1;
const BUILD = "0f8fad5b-d9cb-469f-a165-70867728950e";
const SINCE = "2026-12-01T00:00:00.000Z";
const UNTIL = "2026-12-31T00:00:00.000Z";
const FENCE = {
  floor: "2026-01-01T00:00:00.000000Z",
  expired: null,
  days: 365,
  distinct_id: null,
  cutoff: null,
  incarnation: "1",
};

const uuidOf = (index: number) =>
  `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const event = (
  index: number,
  name: string,
  distinctId: string,
  timestamp: string,
  fields: Partial<StreamRecord> = {},
): StreamRecord => ({
  project_id: PROJECT,
  uuid: uuidOf(index),
  event: name,
  distinct_id: distinctId,
  properties: "{}",
  timestamp,
  received_at: timestamp,
  session_id: null,
  fingerprint: null,
  kind: "event",
  request_index: 0,
  ...fields,
});

const crash = (message: string, extra: Readonly<Record<string, string>> = {}) =>
  JSON.stringify({ $exception_values: message, $lib: "web", ...extra });

const EVENTS: readonly StreamRecord[] = [
  event(1, "$pageview", "ana", "2026-12-07T12:00:00.123456Z", {
    session_id: "s1",
  }),
  event(2, "signup", "ana", "2026-12-07T13:00:00.000000Z", {
    session_id: "s1",
  }),
  event(3, "$pageview", "ben", "2026-12-08T09:00:00.000000Z", {
    session_id: "s2",
  }),
  event(4, "$exception", "ana", "2026-12-08T10:00:00.000001Z", {
    fingerprint: "disk",
    properties: crash("Disk (full) at /var"),
  }),
  event(5, "$exception", "ben", "2026-12-09T11:00:00.000000Z", {
    fingerprint: "disk",
    properties: crash("disk again", { $lib: "node" }),
  }),
  event(6, "$exception", "ben", "2026-12-09T12:00:00.000000Z", {
    fingerprint: "net",
    properties: crash("socket's closed"),
  }),
];

const RETRIED: readonly StreamRecord[] = [
  ...EVENTS,
  event(3, "$pageview", "ben", "2026-12-08T09:00:00.000000Z", {
    session_id: "s2",
    received_at: "2026-12-08T09:05:00.000000Z",
  }),
];

const checksum = (rows: readonly IdentityBuildRow[]) =>
  rows.reduce((sum, row) => sum + row.checksum, 0);

const BASE = [
  sentinelRow(PROJECT, BUILD, 0),
  ...aliasRows(
    PROJECT,
    BUILD,
    0,
    {
      distinctId: "ana",
      cutoff: null,
      entry: { distinctId: "ana", key: "person-1", retired: [] },
    },
    false,
  ),
  ...aliasRows(
    PROJECT,
    BUILD,
    0,
    {
      distinctId: "ben",
      cutoff: null,
      entry: { distinctId: "ben", key: "person-1", retired: [] },
    },
    false,
  ),
];
const PIN = {
  id: BUILD,
  batch: 0,
  rows: BASE.length,
  checksum: checksum(BASE),
};

const read = (
  { query, project }: OpenedEvents,
  text: string,
  options: ScopeOptions = {},
) =>
  Effect.map(
    query.run(
      scopedIn(query.engine)("events")(project, [FENCE], text, {
        personKeys: [],
        ...options,
      }),
    ),
    ({ rows }) => rows,
  );

const counts = (
  opened: OpenedEvents,
  by: EventCountsBy,
  name?: string,
  clock: Clock = UTC_CLOCK,
) =>
  Effect.map(
    read(
      opened,
      scopedCountQuery(by, {
        projectId: opened.project,
        since: SINCE,
        event: name,
        clock,
      }),
    ),
    (rows) => rows.map((row) => [row["key"], row["n"]]),
  );

export const eventQueryContract = (open: OpenEvents) => {
  it.effect("answers rows by column name, with columns in SELECT order", () =>
    Effect.gen(function* () {
      const opened = yield* open(EVENTS);
      const { project, query } = opened;
      const { events } = query.engine.tables;
      const answer = yield* query.run(
        `SELECT count(*) AS total, min(uuid) AS first_uuid, max(fingerprint) AS none, min(timestamp) AS at, avg(1.5) AS mean
 FROM ${events} WHERE project_id = ${String(project)} AND event = '$pageview'`,
      );
      expect(answer.columns).toEqual([
        "total",
        "first_uuid",
        "none",
        "at",
        "mean",
      ]);
      expect(answer.types).toHaveLength(5);
      const [row] = answer.rows;
      expect(answer.rows).toHaveLength(1);
      expect(row).toMatchObject({
        total: 2,
        first_uuid: uuidOf(1),
        none: null,
        mean: 1.5,
      });
      expect(String(row?.["at"])).toMatch(/^2026-12-07T12:00:00\.123456/u);
      expect(normalizeLakeTimestamp(String(row?.["at"]))).toBe(
        "2026-12-07T12:00:00.123Z",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("names the columns of an empty result", () =>
    Effect.gen(function* () {
      const { query } = yield* open([]);
      const answer = yield* query.run(
        `SELECT uuid, event FROM ${query.engine.tables.events} WHERE project_id = -1`,
      );
      expect(answer.columns).toEqual(["uuid", "event"]);
      expect(answer.rows).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("counts a retried event once", () =>
    Effect.gen(function* () {
      const opened = yield* open(RETRIED);
      expect(yield* counts(opened, "day")).toEqual([
        ["2026-12-07", 2],
        ["2026-12-08", 2],
        ["2026-12-09", 2],
      ]);
      expect(
        yield* counts(opened, "day", undefined, {
          seconds: 45_900,
          changes: [],
        }),
      ).toEqual([
        ["2026-12-08", 4],
        ["2026-12-09", 1],
        ["2026-12-10", 1],
      ]);
      expect(
        yield* counts(opened, "day", undefined, {
          seconds: -46_800,
          changes: [
            { at: "2026-12-07T12:30:00.000Z", seconds: 0 },
            { at: "2026-12-09T11:30:00.000Z", seconds: 46_800 },
          ],
        }),
      ).toEqual([
        ["2026-12-06", 1],
        ["2026-12-07", 1],
        ["2026-12-08", 2],
        ["2026-12-09", 1],
        ["2026-12-10", 1],
      ]);
      expect(yield* counts(opened, "event")).toEqual([
        ["$exception", 3],
        ["$pageview", 2],
        ["signup", 1],
      ]);
      expect(yield* counts(opened, "total", "$pageview")).toEqual([
        ["total", 2],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("summarizes issues from their first event", () =>
    Effect.gen(function* () {
      const opened = yield* open(EVENTS);
      const rows = yield* read(
        opened,
        issueQuery({ lower: SINCE, upper: UNTIL }, ["disk", "net"]),
      );
      const issues = rows
        .map((row) => ({
          fingerprint: row["fingerprint"],
          properties: row["properties"],
          occurrences: row["occurrences"],
        }))
        .toSorted((left, right) =>
          String(left.fingerprint).localeCompare(String(right.fingerprint)),
        );
      expect(issues).toEqual([
        {
          fingerprint: "disk",
          properties: crash("Disk (full) at /var"),
          occurrences: 2,
        },
        {
          fingerprint: "net",
          properties: crash("socket's closed"),
          occurrences: 1,
        },
      ]);
      const recent = yield* read(
        opened,
        issueQuery({ lower: "2026-12-09T00:00:00.000Z" }, "disk"),
      );
      expect(recent.map((row) => row["occurrences"])).toEqual([1]);
    }).pipe(Effect.scoped),
  );

  it.effect("searches issue text literally and without case", () =>
    Effect.gen(function* () {
      const opened = yield* open(EVENTS);
      const found = (filters: Parameters<typeof conditionsOf>[1]) =>
        Effect.gen(function* () {
          const where = yield* conditionsOf(opened.query.engine, filters);
          const rows = yield* read(
            opened,
            `SELECT uuid FROM events WHERE ${["event = '$exception'", ...where].join(" AND ")} ORDER BY uuid`,
          );
          return rows.map((row) => row["uuid"]);
        });
      expect(yield* found({ searchQuery: "DISK" })).toEqual([
        uuidOf(4),
        uuidOf(5),
      ]);
      expect(yield* found({ searchQuery: "(FULL)" })).toEqual([uuidOf(4)]);
      expect(yield* found({ searchQuery: '"t\'s c"' })).toEqual([uuidOf(6)]);
      expect(yield* found({ searchQuery: "d.sk" })).toEqual([]);
      expect(yield* found({ library: "node" })).toEqual([uuidOf(5)]);
    }).pipe(Effect.scoped),
  );

  it.effect("pages events newest first", () =>
    Effect.gen(function* () {
      const opened = yield* open(EVENTS);
      const page = {
        projectId: opened.project,
        before: "2026-12-08T10:00:00.000001Z",
        after: SINCE,
        event: null,
        distinctId: null,
        personUuid: null,
        personPk: null,
        includePerson: false,
        limit: 2,
        offset: 0,
      };
      const rows = yield* read(opened, eventQuery(page));
      expect(rows.map((row) => row["uuid"])).toEqual([uuidOf(3), uuidOf(2)]);
      expect(rows[1]).toMatchObject({
        event: "signup",
        distinct_id: "ana",
        properties: "{}",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("finds the sessions that saw every named event", () =>
    Effect.gen(function* () {
      const opened = yield* open(EVENTS);
      const sessions = (operand: "AND" | "OR") =>
        Effect.map(
          read(
            opened,
            sessionQuery({
              events: ["$pageview", "signup"],
              eventsFrom: SINCE,
              eventsTo: null,
              now: UNTIL,
              operand,
            }),
          ),
          (rows) => rows.map((row) => String(row["session_id"])).toSorted(),
        );
      expect(yield* sessions("AND")).toEqual(["s1"]);
      expect(yield* sessions("OR")).toEqual(["s1", "s2"]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads people through a published identity build", () =>
    Effect.gen(function* () {
      const opened = yield* open(EVENTS, BASE);
      const { engine, run } = opened.query;
      const probe = yield* run(
        buildProbe(engine.tables.identityBuilds, opened.project, PIN),
      );
      expect(probe.rows).toEqual([
        { build_rows: PIN.rows, build_checksum: PIN.checksum },
      ]);
      const people = "SELECT count(DISTINCT person_key) AS people FROM events";
      expect(yield* read(opened, people)).toEqual([{ people: 2 }]);
      expect(yield* read(opened, people, { build: PIN })).toEqual([
        { people: 1 },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("is unavailable when the build it needs isn't all there", () =>
    Effect.gen(function* () {
      const opened = yield* open(EVENTS, BASE.slice(0, -1));
      const failure = yield* Effect.flip(
        read(opened, "SELECT count(DISTINCT person_key) AS n FROM events", {
          build: PIN,
        }),
      );
      expect(failure).toBeInstanceOf(QueryUnavailable);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a result over the caller's byte limit", () =>
    Effect.gen(function* () {
      const { project, query } = yield* open([
        event(1, "big", "ana", "2026-12-07T12:00:00.000000Z", {
          properties: JSON.stringify({ text: "x".repeat(20_000) }),
        }),
      ]);
      const text = `SELECT properties FROM ${query.engine.tables.events} WHERE project_id = ${String(project)}`;
      expect(yield* Effect.flip(query.run(text, 10_000))).toEqual(
        new QueryResultTooLarge({ limit: 10_000 }),
      );
      expect((yield* query.run(text, 40_000)).rows).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
};
