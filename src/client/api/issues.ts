import { Effect } from "effect";
import { Atom } from "effect/reactivity";

import type { EventRange } from "@/client/lib/event-range";
import { issueEventsAfter, issuesSince } from "@/client/lib/event-range";
import type { Paging } from "@/client/lib/search-params";
import type {
  IssueEventsResult,
  NamedIssueEvents,
} from "@/server/api/issue-events-schemas";
import { NO_PERSON } from "@/server/api/issue-events-schemas";
import { STATUSES } from "@/server/api/issue-fields";
import type {
  IssueDetail,
  IssuesResult,
} from "@/server/api/issue-query-schemas";

import { action, api, queryFamily } from "./atoms.ts";
import { runQuery } from "./query.ts";

export const ISSUE_STATUSES = STATUSES;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export const SORTED_BY = ["last_seen", "occurrences"] as const;
export const ORDER_DIRECTIONS = ["ASC", "DESC"] as const;

export const isIssueStatus = (status: string): status is IssueStatus =>
  ISSUE_STATUSES.some((each) => each === status);

export type ListedIssue = (typeof IssuesResult.Type)["results"][number];
export type Issue = typeof IssueDetail.Type;

export const issueKeys = {
  exists: (projectId: number) => `issue-exists:${projectId}`,
  lists: (projectId: number) => `issues:${projectId}`,
  one: (projectId: number, issueId: string) => `issue:${projectId}:${issueId}`,
};

const ofIssue = (projectId: number, issueId: string) => ({
  project_id: String(projectId),
  id: issueId,
});

export const issuesAtom = queryFamily(
  ({
    projectId,
    status,
    range,
    q,
    orderBy,
    orderDirection,
    paging,
  }: {
    readonly projectId: number;
    readonly status: IssueStatus | "all";
    readonly range: EventRange;
    readonly q: string;
    readonly orderBy: (typeof SORTED_BY)[number];
    readonly orderDirection: (typeof ORDER_DIRECTIONS)[number];
    readonly paging: Paging;
  }) =>
    api((client) =>
      client.projects.queryIssues({
        params: { project_id: String(projectId) },
        payload: {
          status,
          dateRange: { date_from: issuesSince(range) },
          filterTestAccounts: false,
          ...(q === "" ? {} : { searchQuery: q }),
          orderBy,
          orderDirection,
          limit: paging.size,
          offset: paging.offset,
        },
      }),
    ).pipe(
      Effect.map(({ results, nextOffset }) => ({
        rows: results,
        next: nextOffset === undefined ? null : String(nextOffset),
      })),
    ),
  ({ projectId }) => ({ keys: [issueKeys.lists(projectId)] }),
);

export const issueExistsAtom = queryFamily(
  (projectId: number) =>
    api((client) =>
      client.projects.issueExists({
        params: { project_id: String(projectId) },
      }),
    ),
  (projectId) => ({ keys: [issueKeys.exists(projectId)] }),
);

interface OfIssue {
  readonly projectId: number;
  readonly issueId: string;
}

interface RangedIssue extends OfIssue {
  readonly range: EventRange;
}

export const issueAtom = queryFamily(
  ({ projectId, issueId, range }: RangedIssue) =>
    api((client) =>
      client.projects.queryIssue({
        params: { project_id: String(projectId) },
        payload: {
          issueId,
          dateRange: { date_from: issuesSince(range) },
          filterTestAccounts: false,
        },
      }),
    ),
  ({ projectId, issueId }) => ({ keys: [issueKeys.one(projectId, issueId)] }),
);

interface EventsBetween {
  readonly after: string;
  readonly before?: string;
}

const eventsOf = (
  { projectId, issueId }: OfIssue,
  between: EventsBetween,
  { size, offset }: Paging,
) =>
  Effect.map(
    runQuery(
      projectId,
      {
        kind: "ErrorTrackingIssueEventsQuery",
        issueId,
        source: {
          kind: "EventsQuery",
          event: "$exception",
          select: ["*", "person_display_name"],
          where: [`issue_id = toUUID('${issueId}')`],
          ...between,
          limit: size,
          offset,
        },
      },
      (
        answer,
      ): answer is typeof IssueEventsResult.Type & {
        readonly results: typeof NamedIssueEvents.Type;
      } => "nextCursor" in answer,
    ),
    ({ results, hasMore }) => ({
      rows: results.map(([event, { id, display_name: name }]) => ({
        ...event,
        person: id === NO_PERSON ? null : { uuid: id, name },
      })),
      next: hasMore ? String(offset + size) : null,
    }),
  );

export type IssueEvent = Effect.Success<
  ReturnType<typeof eventsOf>
>["rows"][number];

const HOUR_MS = 3_600_000;

const hoursFrom = (time: string, hours: number) =>
  new Date(Date.parse(time) + hours * HOUR_MS).toISOString();

export const issueEventsAtom = queryFamily(
  ({ paging, ...issue }: RangedIssue & { readonly paging: Paging }) =>
    (get) =>
      Effect.gen(function* issueEvents() {
        const page = yield* eventsOf(
          issue,
          { after: issueEventsAfter(issue.range) },
          paging,
        );
        if (page.rows.length > 0) {
          return page;
        }
        const { impact, last_seen: seen } = yield* get.resultOnce(
          issueAtom(issue),
        );
        return (impact.occurrences ?? 0) === 0
          ? yield* eventsOf(
              issue,
              { after: hoursFrom(seen, -1), before: hoursFrom(seen, 1) },
              paging,
            )
          : page;
      }),
);

const SESSION_ID = /^[\dA-Za-z-]{1,70}$/u;

export const sessionsIn = (events: readonly IssueEvent[]): unknown[] =>
  events.map(({ properties }) => properties["$session_id"]);

export const sessionIdsOf = (sessions: readonly unknown[]): string[] => [
  ...new Set(
    sessions.flatMap((session) =>
      typeof session === "string" && SESSION_ID.test(session) ? [session] : [],
    ),
  ),
];

export const watchableSessionsAtom = queryFamily(
  ({
    projectId,
    sessionIds,
  }: {
    readonly projectId: number;
    readonly sessionIds: readonly string[];
  }) =>
    sessionIds.length === 0
      ? Effect.succeed<ReadonlySet<string>>(new Set())
      : api((client) =>
          client.projects.listRecordings({
            params: { project_id: String(projectId) },
            query: {
              session_ids: JSON.stringify(sessionIds),
              limit: String(sessionIds.length),
            },
          }),
        ).pipe(
          Effect.map(
            (page): ReadonlySet<string> =>
              new Set(page.results.map((recording) => recording.id)),
          ),
        ),
);

interface StatusChange {
  readonly status: IssueStatus;
  readonly issue: Issue;
}

export const setIssueStatus = Atom.family(
  ({ projectId, issueId, range }: RangedIssue) =>
    action(
      ({ status, issue }: StatusChange, get) =>
        api((client) =>
          client.projects.updateIssue({
            params: ofIssue(projectId, issueId),
            payload: { status },
          }),
        ).pipe(
          Effect.tap((updated) =>
            Effect.sync(() => {
              get.set(issueAtom({ projectId, issueId, range }), {
                ...issue,
                status: updated.status,
              });
            }),
          ),
        ),
      () => [issueKeys.one(projectId, issueId), issueKeys.lists(projectId)],
    ),
);
