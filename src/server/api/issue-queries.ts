import { Clock, Effect, Option } from "effect";

import { Issues } from "../../issues/issues.ts";
import { Projects } from "../../projects/projects.ts";
import type { ProjectCaller } from "./envelope.ts";
import { invalidInput } from "./errors.ts";
import { isDefaultRange, periodOf } from "./issue-period.ts";
import type { IssueQuery, IssuesQuery } from "./issue-query-schemas.ts";
import {
  hasTestAccountFilters,
  issueDetail,
  searchIssues,
} from "./issue-search.ts";
import { boundedLakeRead, laneOf } from "./query-slots.ts";
import { wakeWhileEmpty } from "./wake-while-empty.ts";

type Project = ProjectCaller["Service"];

const canFilterTestAccounts = (projectId: number, asked: boolean | undefined) =>
  asked === false
    ? Effect.void
    : Effect.flatMap(Projects, (projects) => projects.get(projectId)).pipe(
        Effect.flatMap((project) =>
          Option.exists(project, hasTestAccountFilters)
            ? Effect.fail(
                invalidInput(
                  "OpenHawk can't leave this project's test accounts out of error tracking yet. Send filterTestAccounts as false.",
                  "filterTestAccounts",
                ),
              )
            : Effect.void,
        ),
      );

const PAGING: ReadonlySet<string> = new Set([
  "status",
  "limit",
  "offset",
  "orderBy",
  "orderDirection",
  "filterTestAccounts",
  "dateRange",
]);

const wantsEveryIssue = (query: typeof IssuesQuery.Type) =>
  query.status === "all" &&
  (query.offset ?? 0) === 0 &&
  isDefaultRange(query.dateRange) &&
  Object.keys(query).every((name) => PAGING.has(name));

const onlyOlder = ({ projectId, timezone }: Project) =>
  Effect.gen(function* findOlderIssues() {
    const issues = yield* Issues;
    const { lower } = yield* periodOf(
      undefined,
      yield* Clock.currentTimeMillis,
      timezone,
    );
    return (
      (yield* issues.count({ projectId, status: null, seenSince: lower })) ===
        0 && (yield* issues.any(projectId))
    );
  });

export const queryIssuesAnswer = (
  { payload }: { readonly payload: typeof IssuesQuery.Type },
  project: Project,
) =>
  Effect.gen(function* queryIssues() {
    const { caller, projectId } = project;
    yield* canFilterTestAccounts(projectId, payload.filterTestAccounts);
    const page = yield* boundedLakeRead(
      projectId,
      laneOf(caller),
      searchIssues(project, payload),
    );
    const empty =
      page.results.length === 0 && !page.hasMore && wantsEveryIssue(payload);
    yield* wakeWhileEmpty(caller, empty && !(yield* onlyOlder(project)));
    return page;
  });

export const queryIssueAnswer = (
  { payload }: { readonly payload: typeof IssueQuery.Type },
  project: Project,
) =>
  Effect.gen(function* queryIssue() {
    const { caller, projectId } = project;
    yield* canFilterTestAccounts(projectId, payload.filterTestAccounts);
    return yield* boundedLakeRead(
      projectId,
      laneOf(caller),
      issueDetail(project, payload.issueId, payload.dateRange),
    );
  });
