import { Clock, DateTime, Effect, Option } from "effect";
import type { HttpServerRequest } from "effect/http";

import type { IssueRecord } from "../../issues/issues.ts";
import { Issues } from "../../issues/issues.ts";
import type { Lane } from "../../query-slots/query-slots.ts";
import { isUuid } from "../lib/ids.ts";
import {
  readTogether,
  sameVisibility,
  visibilityOf,
} from "../storage/basin-reader.ts";
import type { ScopeRange } from "../storage/basin-scope.ts";
import { issueStats, listedStats, shortened } from "./basin-events.ts";
import { issueBody } from "./drf-body.ts";
import type { ProjectCaller } from "./envelope.ts";
import { conflict, notFound } from "./errors.ts";
import { issueChanges } from "./issue-fields.ts";
import { periodOf } from "./issue-period.ts";
import { cameFromAnEvent, isShownAs, keptRange } from "./issue-sent-text.ts";
import { LAKE_ANSWERS } from "./lake-answers.ts";
import type { PageQuery, Queried } from "./pagination.ts";
import { countedLinks, pageOf, pageQuery } from "./pagination.ts";
import { boundedLakeRead, laneOf } from "./query-slots.ts";
import { iso } from "./row-schemas.ts";
import { storageProblem } from "./stored-text.ts";
import { wakeWhileEmpty } from "./wake-while-empty.ts";

type Project = ProjectCaller["Service"];

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const TITLE_KEYS = 100;

const toIssue = (row: IssueRecord) => ({
  id: row.id,
  status: row.status,
  severity: row.severity,
  name: row.name,
  description: row.description,
  first_seen: iso(row.firstSeen),
  assignee: null,
  external_issues: [],
  cohort: null,
  resolved_at: row.resolvedAt === null ? null : iso(row.resolvedAt),
  resolved_until: row.status === "resolved" ? row.resolvedUntil : null,
  latest_release: null,
});

type Title = Pick<IssueRecord, "name" | "description">;

export const titled = <Row extends IssueRecord>(row: Row, event: Title) => ({
  ...row,
  name: row.nameEdited ? row.name : (row.name ?? event.name),
  description: row.descriptionEdited
    ? row.description
    : (row.description ?? event.description),
});

export const listed = (row: IssueRecord, event: Title) =>
  shortened(titled(row, event));

const lacksTitle = (row: IssueRecord) =>
  (row.name === null && !row.nameEdited) ||
  (row.description === null && !row.descriptionEdited);

const issueNotFound = () => notFound("Issue not found");

export const findIssueRow = (projectId: number, id: string) =>
  Effect.gen(function* issueOr404() {
    if (!isUuid(id)) {
      return yield* issueNotFound();
    }
    const row = yield* (yield* Issues).get(projectId, id);
    if (Option.isNone(row)) {
      return yield* issueNotFound();
    }
    return row.value;
  });

const HOUR_MS = 3_600_000;

export const isRecent = (row: IssueRecord, lower: string) =>
  DateTime.toEpochMillis(row.lastSeen) >= Date.parse(lower);

const shownRange = (row: IssueRecord, lower: string): ScopeRange => {
  if (isRecent(row, lower)) {
    return { lower };
  }
  const lastSeen = DateTime.toEpochMillis(row.lastSeen);
  return {
    lower: new Date(lastSeen - HOUR_MS).toISOString(),
    upper: new Date(lastSeen + HOUR_MS).toISOString(),
  };
};

export const UNTITLED: Title = { name: null, description: null };

const spanning = (ranges: readonly ScopeRange[]): ScopeRange => {
  const [lower] = ranges.flatMap((range) => range.lower ?? []).toSorted();
  const uppers = ranges.flatMap((range) => range.upper ?? []).toSorted();
  const upper = uppers.length < ranges.length ? undefined : uppers.at(-1);
  return {
    ...(lower === undefined ? {} : { lower }),
    ...(upper === undefined ? {} : { upper }),
  };
};

export const titlesOf = (
  projectId: number,
  rows: readonly IssueRecord[],
  read: typeof listedStats = issueStats,
) =>
  Effect.gen(function* readTitles() {
    const untitled = rows.filter((row) => lacksTitle(row));
    if (untitled.length === 0) {
      return new Map<string, Title>();
    }
    const { lower } = yield* periodOf(
      undefined,
      yield* Clock.currentTimeMillis,
      "UTC",
    );
    const titles = yield* read(
      projectId,
      untitled.map((row) => row.fingerprint),
      spanning(untitled.map((row) => shownRange(row, lower))),
    );
    const missing = untitled.filter((row) => !titles.has(row.fingerprint));
    return missing.length === 0
      ? titles
      : new Map([
          ...titles,
          ...(yield* read(
            projectId,
            missing.map((row) => row.fingerprint),
            spanning(missing.map((row) => keptRange(row))),
          )),
        ]);
  });

export const listedTitles = (projectId: number, rows: readonly IssueRecord[]) =>
  titlesOf(projectId, rows, listedStats);

const readingTitles = <Success, Failure, Requirements>(
  projectId: number,
  lane: Lane,
  rows: readonly IssueRecord[],
  read: Effect.Effect<Success, Failure, Requirements>,
) =>
  rows.some((row) => lacksTitle(row))
    ? boundedLakeRead(projectId, lane, read)
    : read;

const titledRows = (projectId: number, metadata: readonly IssueRecord[]) =>
  Effect.gen(function* readTitledRows() {
    const rows: IssueRecord[] = [];
    for (let start = 0; start < metadata.length; start += TITLE_KEYS) {
      const batch = metadata.slice(start, start + TITLE_KEYS);
      const titles = yield* listedTitles(projectId, batch);
      for (const row of batch) {
        rows.push(listed(row, titles.get(row.fingerprint) ?? UNTITLED));
      }
    }
    return rows;
  });

const listIssues = (
  projectId: number,
  lane: Lane,
  query: PageQuery,
  base: URL,
) =>
  Effect.gen(function* listIssuesPage() {
    const { limit, offset } = pageOf(query, DEFAULT_LIMIT, MAX_LIMIT);
    const request = { projectId, status: null, seenSince: null, limit, offset };
    const issues = yield* Issues;
    const [count, metadata] = yield* Effect.all(
      [issues.count(request), issues.page({ ...request, newestFirst: true })],
      { concurrency: 2 },
    );
    const rows = yield* readingTitles(
      projectId,
      lane,
      metadata,
      titledRows(projectId, metadata),
    );
    return {
      count,
      ...countedLinks(base, { limit, offset, count }),
      results: rows.map((row) => toIssue(row)),
    };
  }).pipe(readTogether(projectId), Effect.catchTags(LAKE_ANSWERS));

const issueWithTitle = (projectId: number, lane: Lane, id: string) =>
  Effect.gen(function* readIssueWithTitle() {
    const row = yield* findIssueRow(projectId, id);
    const titles = yield* readingTitles(
      projectId,
      lane,
      [row],
      titlesOf(projectId, [row]),
    );
    return { row, title: titles.get(row.fingerprint) ?? UNTITLED };
  }).pipe(readTogether(projectId), Effect.catchTags(LAKE_ANSWERS));

const getIssue = (projectId: number, lane: Lane, id: string) =>
  Effect.map(issueWithTitle(projectId, lane, id), ({ row, title }) =>
    toIssue(titled(row, title)),
  );

const edits = (
  projectId: number,
  { row, title }: Effect.Success<ReturnType<typeof issueWithTitle>>,
  field: keyof Title,
  sent: string | null | undefined,
) => {
  const shown = titled(row, title)[field];
  if (
    sent === undefined ||
    sent === shown ||
    (sent !== null && shown !== null && isShownAs(sent, shown))
  ) {
    return Effect.succeed(false);
  }
  return sent === null || !lacksTitle(row)
    ? Effect.succeed(true)
    : Effect.map(
        cameFromAnEvent(projectId, row, field, sent),
        (generated) => !generated,
      );
};

export const updateIssue = (
  projectId: number,
  lane: Lane,
  id: string,
  body: Readonly<Record<string, unknown>>,
  textVersion?: number,
) =>
  Effect.gen(function* updateIssueFields() {
    const { name, description, ...changes } = yield* issueChanges(body);
    const before = yield* visibilityOf(projectId);
    const issue = yield* issueWithTitle(projectId, lane, id);
    const { row, title } = issue;
    const [editsName, editsDescription] = yield* readingTitles(
      projectId,
      lane,
      name === undefined && description === undefined ? [] : [row],
      Effect.all(
        [
          edits(projectId, issue, "name", name),
          edits(projectId, issue, "description", description),
        ],
        { concurrency: 2 },
      ).pipe(readTogether(projectId), Effect.catchTags(LAKE_ANSWERS)),
    );
    const isSaved = yield* (yield* Issues).update({
      projectId,
      id: row.id,
      changes: {
        ...changes,
        ...(name !== undefined && editsName ? { name } : {}),
        ...(description !== undefined && editsDescription
          ? { description }
          : {}),
      },
      textVersion,
    });
    const saved = yield* findIssueRow(projectId, id);
    if (!isSaved) {
      return yield* conflict(
        "Events were deleted with a person since you read this issue. Read it again, and send its text_version with the new name or description.",
      );
    }
    return sameVisibility(before, yield* visibilityOf(projectId))
      ? toIssue(titled(saved, title))
      : yield* getIssue(projectId, lane, id).pipe(
          Effect.catchTag("ApiError", (error) =>
            error.status === 429 || error.status >= 500
              ? Effect.die(error)
              : Effect.fail(error),
          ),
        );
  });

interface IssueRequest {
  readonly params: { readonly id: string };
}

export const listIssuesAnswer = (
  { query }: Queried<"limit" | "offset">,
  { caller, projectId, url }: Project,
) => listIssues(projectId, laneOf(caller), pageQuery(query), url);

export const issueExistsAnswer = (
  _request: unknown,
  { caller, projectId }: Project,
) =>
  Effect.gen(function* issueExistsRequest() {
    const exists = yield* (yield* Issues).any(projectId);
    yield* wakeWhileEmpty(caller, !exists);
    return { exists };
  });

export const getIssueAnswer = (
  { params, query }: IssueRequest & Queried<"fingerprint">,
  { caller, projectId }: Project,
) =>
  Effect.gen(function* () {
    const { fingerprint = "" } = query;
    const canOwn =
      isUuid(params.id) &&
      fingerprint !== "" &&
      storageProblem(fingerprint) === undefined;
    const [owner] = canOwn
      ? yield* (yield* Issues).byFingerprint(projectId, [fingerprint])
      : [];
    return owner === undefined || owner.id === params.id.toLowerCase()
      ? yield* getIssue(projectId, laneOf(caller), params.id)
      : { issue_id: owner.id };
  });

export const updateIssueAnswer = (
  {
    params,
    request,
  }: IssueRequest & { readonly request: HttpServerRequest.HttpServerRequest },
  { caller, projectId }: Project,
) =>
  Effect.flatMap(issueBody(request), (body) =>
    updateIssue(projectId, laneOf(caller), params.id, body),
  );
