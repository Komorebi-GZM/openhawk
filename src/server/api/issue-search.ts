import { Clock, Effect } from "effect";

import { Issues } from "../../issues/issues.ts";
import type { IssueRecord } from "../../issues/issues.ts";
import type { ProjectRecord } from "../../projects/projects.ts";
import { readTogether, visibilityOf } from "../storage/basin-reader.ts";
import { EventQuery } from "../storage/event-query.ts";
import { findEvents } from "./basin-events.ts";
import type { InTimezone } from "./envelope.ts";
import { invalidInput } from "./errors.ts";
import { literalTextProblem } from "./events-params.ts";
import type { EventContext } from "./issue-event-fields.ts";
import { issueEventFields, topInAppFrame } from "./issue-event-fields.ts";
import type { Impact } from "./issue-impact.ts";
import { impactsAfter, shownImpacts } from "./issue-impact.ts";
import type { DateRange, Period } from "./issue-period.ts";
import { periodOf, sampledPeriodOf } from "./issue-period.ts";
import type { IssueOrder } from "./issue-ranking.ts";
import { rankedIssues } from "./issue-ranking.ts";
import type { IssueFilters } from "./issue-search-conditions.ts";
import { conditionsOf, contains, oneOf } from "./issue-search-conditions.ts";
import {
  findIssueRow,
  isRecent,
  listed,
  listedTitles,
  titled,
  titlesOf,
  UNTITLED,
} from "./issues.ts";
import { LAKE_ANSWERS } from "./lake-answers.ts";
import { momentOf, namesMoment } from "./relative-dates.ts";
import { iso } from "./row-schemas.ts";

export const hasTestAccountFilters = ({
  settings,
}: Pick<ProjectRecord, "settings">) => {
  const filters = settings["test_account_filters"];
  return Array.isArray(filters) && filters.length > 0;
};

export interface IssueSearch extends IssueFilters {
  readonly dateRange?: DateRange | undefined;
  readonly status?: string;
  readonly orderBy?: IssueOrder;
  readonly orderDirection?: "ASC" | "DESC";
  readonly limit?: number;
  readonly offset?: number;
  readonly firstSeenAfter?: string | undefined;
}

const NO_IMPACTS: Effect.Success<ReturnType<typeof shownImpacts>> = new Map();

const SPARE_ROWS = 25;

const RELATIVE_DATE = /^-?\d+[hdwmqysM]$/u;

const NONE_STORED: {
  readonly rows: readonly IssueRecord[];
  readonly spare: readonly IssueRecord[];
  readonly hasMore: boolean;
} = { rows: [], spare: [], hasMore: false };

const latestSeen = (
  projectId: number,
  status: string | null,
  period: Period,
  { limit, offset }: { readonly limit: number; readonly offset: number },
) =>
  Effect.gen(function* readLatestSeen() {
    const rows = yield* (yield* Issues).page({
      projectId,
      status,
      seenSince: period.lower,
      limit: limit + SPARE_ROWS,
      offset,
    });
    return {
      rows: rows.slice(0, limit),
      spare: rows.slice(limit),
      hasMore: rows.length > limit,
    };
  });

const rowsOf = (page: readonly { readonly row: IssueRecord }[]) =>
  page.map(({ row }) => row);

const asPage = ({ rows, hasMore }: typeof NONE_STORED) => ({
  page: rows.map((row) => ({ row, titleOnly: false })),
  hasMore,
});

const storedTimesHold = (
  projectId: number,
  status: string | null,
  period: Period,
) =>
  Effect.gen(function* checkStoredTimes() {
    const [{ erasures }, ahead] = yield* Effect.all(
      [
        visibilityOf(projectId),
        (yield* Issues).page({
          projectId,
          status,
          seenSince: period.upper,
          limit: 1,
          offset: 0,
        }),
      ],
      { concurrency: 2 },
    );
    return erasures === 0 && ahead.length === 0;
  });

export const searchIssues = (
  { projectId, timezone }: InTimezone,
  search: IssueSearch,
) =>
  Effect.gen(function* searchIssuePage() {
    const {
      status: asked = "active",
      orderBy = "occurrences",
      orderDirection = "DESC",
      limit = 10,
      offset = 0,
    } = search;
    const status = asked === "all" ? null : asked;
    const now = yield* Clock.currentTimeMillis;
    const period = yield* periodOf(search.dateRange, now, timezone);
    const { engine } = yield* EventQuery;
    const where = yield* conditionsOf(engine, search);
    if (
      search.firstSeenAfter !== undefined &&
      !RELATIVE_DATE.test(search.firstSeenAfter) &&
      !namesMoment(search.firstSeenAfter)
    ) {
      return yield* invalidInput(
        "firstSeenAfter must be an ISO timestamp or a relative date, such as -24h or -7d.",
        "firstSeenAfter",
      );
    }
    const firstSeenAfter =
      search.firstSeenAfter === undefined
        ? null
        : yield* momentOf("firstSeenAfter", search.firstSeenAfter, {
            now,
            timezone: "UTC",
          });
    const mostImpact = rankedIssues(
      projectId,
      { status, orderBy, orderDirection, firstSeenAfter, limit, offset },
      period,
      search,
    );
    const latestFirst =
      orderBy === "last_seen" &&
      orderDirection === "DESC" &&
      where.length === 0 &&
      firstSeenAfter === null &&
      (search.dateRange?.date_to ?? null) === null;
    const stored = latestFirst
      ? yield* latestSeen(projectId, status, period, { limit, offset })
      : NONE_STORED;
    const holds =
      latestFirst && (yield* storedTimesHold(projectId, status, period));
    const detailsOf = (rows: readonly IssueRecord[], conditions = where) =>
      Effect.all(
        {
          read: Effect.succeed(rows),
          impacts:
            rows.length === 0
              ? Effect.succeed(NO_IMPACTS)
              : shownImpacts(
                  projectId,
                  period,
                  conditions,
                  rows.map((row) => row.fingerprint),
                ),
          titles: listedTitles(projectId, rows),
        },
        { concurrency: 2 },
      );
    const [{ page, hasMore }, early] = yield* Effect.all(
      [
        holds ? Effect.succeed(asPage(stored)) : mostImpact,
        holds
          ? detailsOf(stored.rows)
          : detailsOf([...stored.rows, ...stored.spare]).pipe(
              Effect.catchTag("QueryResultTooLarge", () => detailsOf([])),
            ),
      ],
      { concurrency: 2 },
    );
    const alreadyRead = new Set(early.read.map((row) => row.fingerprint));
    const unread = page.filter(({ row }) => !alreadyRead.has(row.fingerprint));
    const [late, lateByTitle] = yield* Effect.all(
      [
        detailsOf(rowsOf(unread.filter(({ titleOnly }) => !titleOnly))),
        detailsOf(
          rowsOf(unread.filter(({ titleOnly }) => titleOnly)),
          yield* conditionsOf(engine, { ...search, searchQuery: undefined }),
        ),
      ],
      { concurrency: 2 },
    );
    const impacts = new Map([
      ...early.impacts,
      ...late.impacts,
      ...lateByTitle.impacts,
    ]);
    const titles = new Map([
      ...early.titles,
      ...late.titles,
      ...lateByTitle.titles,
    ]);
    return {
      results: rowsOf(page).flatMap((row) => {
        const impact = impacts.get(row.fingerprint);
        if (impact === undefined) {
          return [];
        }
        const issue = listed(row, titles.get(row.fingerprint) ?? UNTITLED);
        return [
          {
            id: issue.id,
            name: issue.name,
            description: issue.description,
            status: issue.status,
            severity: issue.severity,
            first_seen: iso(issue.firstSeen),
            last_seen: iso(impact.lastSeen),
            library: impact.library,
            source: impact.source,
            assignee: null,
            aggregations: {
              occurrences: impact.occurrences,
              users: impact.users,
              sessions: impact.sessions,
            },
          },
        ];
      }),
      hasMore,
      limit,
      offset,
      ...(hasMore ? { nextOffset: offset + limit } : {}),
    };
  }).pipe(readTogether(projectId), Effect.catchTags(LAKE_ANSWERS));

const innermostText = (
  properties: Readonly<Record<string, unknown>>,
  name: string,
) => {
  const values = properties[name];
  const last: unknown = Array.isArray(values) ? values.at(-1) : undefined;
  return typeof last === "string" && last !== "" ? last : undefined;
};

export const issueDetail = (
  { projectId, timezone }: InTimezone,
  id: string,
  range: DateRange | undefined,
) =>
  Effect.gen(function* readIssueDetail() {
    const issue = yield* findIssueRow(projectId, id);
    const now = yield* Clock.currentTimeMillis;
    const period = yield* periodOf(range, now, timezone);
    const sampled = yield* sampledPeriodOf(range, now, timezone);
    const latestIn = (within: Period) =>
      findEvents(projectId, issue, { limit: 1, offset: 0, range: within });
    const recent = isRecent(issue, period.lower);
    const [impacts, [event], [framed], titles] = yield* Effect.all(
      [
        recent
          ? impactsAfter(projectId, period, [
              oneOf("fingerprint", [issue.fingerprint]),
            ])
          : Effect.succeed(new Map<string, Impact>()),
        recent ? latestIn(period) : Effect.succeed([]),
        recent && sampled.upper !== period.upper
          ? latestIn(sampled)
          : Effect.succeed([]),
        titlesOf(projectId, [issue]),
      ],
      { concurrency: 3 },
    );
    const impact = impacts.get(issue.fingerprint);
    const { name, description } = titled(
      issue,
      titles.get(issue.fingerprint) ?? UNTITLED,
    );
    const properties: Readonly<Record<string, unknown>> =
      event?.properties ?? {};
    const library = properties["$lib"];
    const source = innermostText(properties, "$exception_sources");
    const called = innermostText(properties, "$exception_functions");
    const shown = sampled.upper === period.upper ? event : framed;
    const frame =
      impact === undefined
        ? {}
        : topInAppFrame(shown?.properties ?? {}, { source, function: called });
    return {
      id: issue.id,
      ...(name === null || name === "" ? {} : { name }),
      ...(description === null || description === "" ? {} : { description }),
      text_version: issue.textVersion,
      status: issue.status,
      ...(issue.severity === null ? {} : { severity: issue.severity }),
      first_seen: iso(issue.firstSeen),
      last_seen: iso(impact?.lastSeen ?? issue.lastSeen),
      ...(typeof library === "string" && library !== "" ? { library } : {}),
      ...(source === undefined ? {} : { source }),
      ...(called === undefined ? {} : { function: called }),
      ...(Object.keys(frame).length === 0 ? {} : { top_in_app_frame: frame }),
      impact:
        impact === undefined
          ? {}
          : {
              occurrences: impact.occurrences,
              users: impact.users,
              sessions: impact.sessions,
            },
      external_issues: [],
      summary_status: "not_generated" as const,
    };
  }).pipe(readTogether(projectId), Effect.catchTags(LAKE_ANSWERS));

export interface IssueEventsQuery {
  readonly dateRange?: DateRange | undefined;
  readonly limit: number;
  readonly offset: number;
  readonly orderDirection: "ASC" | "DESC";
  readonly include: readonly EventContext[];
  readonly onlyAppFrames: boolean;
  readonly searchQuery?: string | undefined;
}

export const sampleIssueEvents = (
  { projectId, timezone }: InTimezone,
  id: string,
  query: IssueEventsQuery,
) =>
  Effect.gen(function* readIssueEvents() {
    const issue = yield* findIssueRow(projectId, id);
    const period = yield* sampledPeriodOf(
      query.dateRange,
      yield* Clock.currentTimeMillis,
      timezone,
    );
    const search = query.searchQuery ?? "";
    const { engine } = yield* EventQuery;
    const problem = literalTextProblem("searchQuery", [search]);
    if (problem !== undefined) {
      return yield* problem;
    }
    const { limit, offset } = query;
    const rows = yield* findEvents(projectId, issue, {
      limit: limit + 1,
      offset,
      ascending: query.orderDirection === "ASC",
      ...(search === ""
        ? {}
        : {
            where: contains(
              engine,
              ["$exception_types", "$exception_values", "$current_url"],
              search,
            ),
          }),
      range: period,
    });
    const hasMore = rows.length > limit;
    return {
      results: issueEventFields(
        rows.slice(0, limit).map((row) => ({
          uuid: row.uuid,
          timestamp: iso(row.timestamp),
          distinct_id: row.distinctId,
          properties: row.properties,
        })),
        query,
      ),
      hasMore,
      limit,
      offset,
      ...(hasMore ? { nextOffset: offset + limit } : {}),
    };
  }).pipe(Effect.catchTags(LAKE_ANSWERS));
