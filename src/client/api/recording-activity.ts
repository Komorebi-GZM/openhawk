import { Clock, Duration, Effect, Schema } from "effect";
import type { Atom } from "effect/reactivity";

import { MAX_ROWS } from "@/shared/query-rows";
import { isSameClock, MINUTE_MS } from "@/shared/recording-clock";

import { api, queryFamily } from "./atoms.ts";
import type { RecordingWindow } from "./recordings.ts";
import { recordingAtom } from "./recordings.ts";
import type { Api } from "./request.ts";
import { rowsOf, runSql, sqlLiteral } from "./sql.ts";

const PAGE_SIZE = 10_000;
const AROUND_MS = Duration.toMillis("30 minutes");
const ARRIVING_MS = Duration.toMillis("5 minutes");
const WITHOUT_CLASSES = `replaceRegexpAll(
 replaceRegexpAll(elements_chain, '[.][^;"]*:attr__', ':attr__'),
 'attr__class="[^"]*"', '')`;
const ISSUES_PER_REQUEST = "1000";
const MAX_ISSUE_REQUESTS = 10;

const Text = Schema.NullOr(Schema.String);

const SessionEvent = Schema.Struct({
  uuid: Schema.String,
  event: Schema.String,
  distinct_id: Schema.String,
  timestamp: Schema.String,
  window_id: Schema.String,
  device_time: Schema.NullOr(Schema.Finite),
  url: Text,
  action: Text,
  text: Text,
  element: Schema.String,
  error_types: Text,
  error_values: Text,
});
export type SessionEvent = typeof SessionEvent.Type;

const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(SessionEvent));

interface OfRecording {
  readonly projectId: number;
  readonly sessionId: string;
}

const eventsAfter = ({ timestamp, uuid, event }: SessionEvent): string => {
  const [time, id, name] = [timestamp, uuid, event].map((value) =>
    sqlLiteral(value),
  );
  return `timestamp >= ${time} AND (timestamp > ${time} OR uuid > ${id}
 OR (uuid = ${id} AND event > ${name}))`;
};

const sessionQuery = (sessionId: string, from: string, to: string) =>
  `SELECT uuid, event, distinct_id, timestamp, $window_id AS window_id,
 toFloat(properties.$time) AS device_time,
 nullIf(JSONExtractString(properties, '$current_url'), '') AS url,
 nullIf(JSONExtractString(properties, '$event_type'), '') AS action,
 nullIf(JSONExtractString(properties, '$el_text'), '') AS text,
 substring(${WITHOUT_CLASSES}, 1, 600) AS element,
 nullIf(JSONExtractString(properties, '$exception_types'), '') AS error_types,
 nullIf(JSONExtractString(properties, '$exception_values'), '') AS error_values
 FROM events
 WHERE $session_id = ${sqlLiteral(sessionId)}
 AND ${from} AND timestamp <= ${sqlLiteral(to)}
 AND event != '$web_vitals'
 ORDER BY timestamp, uuid, event LIMIT ${PAGE_SIZE}`;

const eventsFrom = (
  { projectId, sessionId }: OfRecording,
  from: string,
  to: string,
): Effect.Effect<Pick<Activity, "events" | "cut">, unknown, Api> =>
  Effect.gen(function* load() {
    const events: SessionEvent[] = [];
    let after = from;
    while (events.length < MAX_ROWS) {
      const result = yield* runSql(
        projectId,
        sessionQuery(sessionId, after, to),
      );
      const page = yield* decodeEvents(rowsOf(result));
      events.push(...page);
      const last = page.at(-1);
      if (last === undefined || page.length < PAGE_SIZE) {
        return { events, cut: false };
      }
      after = eventsAfter(last);
    }
    return { events, cut: true };
  });

interface Activity {
  readonly events: readonly SessionEvent[];
  readonly cut: boolean;
  readonly startedAt: number;
  readonly from: string;
  readonly to: string;
  readonly arriving: boolean;
}

const isoAt = (ms: number) => new Date(ms).toISOString();

export const activityAtom = queryFamily(
  ({ projectId, sessionId }: OfRecording) =>
    (get: Atom.AtomContext): Effect.Effect<Activity, unknown, Api> =>
      Effect.gen(function* load() {
        const recording = yield* get.result(
          recordingAtom({ projectId, sessionId }),
        );
        const now = yield* Clock.currentTimeMillis;
        const start = Date.parse(recording.start_time ?? isoAt(now));
        const end = Date.parse(recording.end_time ?? isoAt(now));
        const from = isoAt(start - AROUND_MS);
        const to = isoAt(end + AROUND_MS);
        return {
          ...(yield* eventsFrom(
            { projectId, sessionId },
            `timestamp >= ${sqlLiteral(from)}`,
            to,
          )),
          startedAt: start,
          from,
          to,
          arriving: now - end < ARRIVING_MS,
        };
      }),
);

interface ErrorsAsked {
  readonly distinct_id: string;
  readonly after: string;
  readonly before: string;
  readonly offset?: string;
}

const issuePage = (
  projectId: number,
  query: ErrorsAsked,
): Effect.Effect<
  {
    readonly found: readonly (readonly [string, string])[];
    readonly next: readonly ErrorsAsked[];
  },
  unknown,
  Api
> =>
  Effect.gen(function* load() {
    const page = yield* api((client) =>
      client.projects.listEvents({
        params: { project_id: String(projectId) },
        query: {
          ...query,
          event: "$exception",
          limit: ISSUES_PER_REQUEST,
        },
      }),
    );
    const found = page.results.flatMap(({ id, properties }) => {
      const issue = properties["$exception_issue_id"];
      return typeof issue === "string" ? [[id, issue] as const] : [];
    });
    if (page.next === null) {
      return { found, next: [] };
    }
    const next = new URL(page.next).searchParams;
    return {
      found,
      next: [
        {
          ...query,
          before: next.get("before") ?? query.before,
          offset: next.get("offset") ?? "0",
        },
      ],
    };
  });

interface ActivityIssues {
  readonly issues: ReadonlyMap<string, string>;
  readonly cut: boolean;
}

export const activityIssuesAtom = queryFamily(
  (recording: OfRecording) =>
    (get: Atom.AtomContext): Effect.Effect<ActivityIssues, unknown, Api> =>
      Effect.gen(function* load() {
        const { events, from, to } = yield* get.result(activityAtom(recording));
        const people = new Set(
          events.flatMap(({ event, distinct_id: id }) =>
            event === "$exception" ? [id] : [],
          ),
        );
        const issues = new Map<string, string>();
        const left: ErrorsAsked[] = Array.from(people, (id) => ({
          distinct_id: id,
          after: from,
          before: to,
        }));
        for (let sent = 0; sent < MAX_ISSUE_REQUESTS; sent += 1) {
          const query = left.shift();
          if (query === undefined) {
            break;
          }
          const { found, next } = yield* issuePage(recording.projectId, query);
          left.push(...next);
          for (const [event, issue] of found) {
            issues.set(event, issue);
          }
        }
        return { issues, cut: left.length > 0 };
      }),
);

export interface Moment {
  readonly event: SessionEvent;
  readonly at: number;
  readonly seekTo: number;
}

const SECOND_MS = 1000;

const startOf = ({ events }: RecordingWindow): number =>
  events[0]?.timestamp ?? 0;

const aheadOf = ({ device_time: device, timestamp }: SessionEvent) =>
  device === null ? null : device * SECOND_MS - Date.parse(timestamp);

const isOnClock = (ahead: number, error: number) =>
  isSameClock(ahead / MINUTE_MS, error);

const timed = (
  windows: readonly RecordingWindow[],
  { events, startedAt }: Pick<Activity, "events" | "startedAt">,
) => {
  const { clocks = [], correctedBy = 0 } = windows[0] ?? {};
  const correctionAt = (ahead: number) =>
    clocks.find(({ error }) => isOnClock(ahead, error))?.correctedBy;
  const start = Math.min(...windows.map((window) => startOf(window)));
  const first = events
    .map((event) => aheadOf(event))
    .find((ahead) => ahead !== null);
  let clock =
    first === undefined
      ? { ahead: start - startedAt, correctedBy: 0 }
      : { ahead: first, correctedBy: correctionAt(first) ?? correctedBy };
  return events.map((event) => {
    const ahead = aheadOf(event);
    if (ahead !== null && !isOnClock(ahead, clock.ahead / MINUTE_MS)) {
      const correction = correctionAt(ahead);
      clock =
        correction === undefined ? clock : { ahead, correctedBy: correction };
    }
    const time =
      event.device_time === null
        ? Date.parse(event.timestamp) + clock.ahead
        : event.device_time * SECOND_MS;
    return { event, time: time - clock.correctedBy };
  });
};

export const placedIn = (
  tab: RecordingWindow,
  windows: readonly RecordingWindow[],
  activity: Pick<Activity, "events" | "startedAt">,
): readonly Moment[] => {
  const start = startOf(tab);
  const length = (tab.events.at(-1)?.timestamp ?? start) - start;
  return timed(windows, activity)
    .filter(({ event: { window_id: id } }) => id === "" || id === tab.id)
    .map(({ event, time }) => {
      const at = time - start;
      return { event, at, seekTo: Math.min(Math.max(at, 0), length) };
    })
    .toSorted((left, right) => left.at - right.at);
};

export const tabAt = (
  windows: readonly RecordingWindow[],
  activity: Pick<Activity, "events" | "startedAt">,
  uuid: string,
): number => {
  const found = windows.map((tab) =>
    placedIn(tab, windows, activity).find(({ event }) => event.uuid === uuid),
  );
  const inside = found.findIndex(
    (moment) => moment !== undefined && moment.at === moment.seekTo,
  );
  return Math.max(
    inside === -1 ? found.findIndex((moment) => moment !== undefined) : inside,
    0,
  );
};

export const outsideTabs = (
  windows: readonly RecordingWindow[],
  events: readonly SessionEvent[],
): number => {
  const tabs = new Set(["", ...windows.map(({ id }) => id)]);
  return events.filter(({ window_id: tab }) => !tabs.has(tab)).length;
};
