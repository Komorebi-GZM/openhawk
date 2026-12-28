import { Effect, Option } from "effect";

import { Dashboards } from "../../dashboards/dashboards.ts";
import type {
  DashboardsUnknown,
  InsightFilter,
  InsightOrder,
  InsightPage,
  InsightRecord,
  Page,
} from "../../dashboards/dashboards.ts";
import type { Caller } from "./auth.ts";
import { author, insightView, mintShortId } from "./dashboard-views.ts";
import type { InTimezone, ProjectCaller } from "./envelope.ts";
import { invalidInput, notFound } from "./errors.ts";
import { INSIGHT_FILTERS } from "./insight-filter-names.ts";
import { insightFilters, NEWEST } from "./insight-filters.ts";
import type { InsightQuery } from "./insight-filters.ts";
import { wrapped } from "./insight-query.ts";
import { searchInsights } from "./insight-search.ts";
import type { PageQuery, Queried } from "./pagination.ts";
import {
  countedLinks,
  pageOf,
  pageQuery,
  searchText,
  textParams,
} from "./pagination.ts";
import type {
  InsightCreate,
  InsightUpdate,
  StoredQuery,
} from "./request-bodies.ts";
import { tagsOf } from "./tags.ts";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const MAX_QUERY_BYTES = 64 * 1024;

const encodedQuery = (query: typeof StoredQuery.Type, missing: string) =>
  Effect.gen(function* encodeQuery() {
    if (query === null || Object.keys(query).length === 0) {
      return yield* invalidInput(missing, "query");
    }
    const text = wrapped(query, JSON.stringify(query));
    if (new TextEncoder().encode(text).byteLength > MAX_QUERY_BYTES) {
      return yield* invalidInput(
        `query must be at most ${MAX_QUERY_BYTES} bytes.`,
        "query",
      );
    }
    return text;
  });

const view = ({ projectId, timezone }: InTimezone, row: InsightRecord) =>
  Effect.gen(function* insightWithTiles() {
    const tiles = yield* (yield* Dashboards).tilesOf(projectId, [row.id]);
    return insightView(timezone, row, tiles);
  });

const insightNotFound = () => notFound("Insight not found.");

const find = (projectId: number, id: string, withDeleted = false) =>
  Effect.gen(function* insightOr404() {
    const numeric = /^\d{1,15}$/u.test(id) ? Number(id) : null;
    const row = yield* (yield* Dashboards).insight({
      projectId,
      id: numeric,
      shortId: id,
      withDeleted,
    });
    return Option.isSome(row) ? row.value : yield* insightNotFound();
  });

const unknownDashboards = ({ ids }: DashboardsUnknown) =>
  Effect.fail(
    invalidInput(`Dashboard not found: ${ids.join(", ")}`, "dashboards"),
  );

export const getInsight = (project: InTimezone, id: string) =>
  Effect.flatMap(find(project.projectId, id), (row) => view(project, row));

const wholePage = (filter: InsightFilter, page: InsightPage) =>
  Effect.gen(function* listPage() {
    const store = yield* Dashboards;
    return {
      count: yield* store.countInsights(filter),
      rows: yield* store.insightPage(filter, page),
      match: null,
    };
  });

const searchedPage = (
  filter: InsightFilter,
  search: string,
  page: Page,
  order: InsightOrder | undefined,
) =>
  Effect.gen(function* searchPage() {
    const store = yield* Dashboards;
    const { ids, match } = searchInsights(
      yield* store.insightTexts(filter),
      search,
    );
    if (order !== undefined) {
      const listed = yield* wholePage({ ...filter, ids }, { ...page, order });
      return { ...listed, match };
    }
    const shown = ids.slice(page.offset, page.offset + page.limit);
    const found = new Map(
      (yield* store.insights(filter.projectId, shown)).map((row) => [
        row.id,
        row,
      ]),
    );
    return {
      count: ids.length,
      rows: shown.flatMap((id) => found.get(id) ?? []),
      match,
    };
  });

export const listInsights = (
  project: InTimezone,
  query: InsightQuery & PageQuery,
  base: URL,
  viewer: string | null = null,
) =>
  Effect.gen(function* listInsightPage() {
    const { projectId, timezone } = project;
    const { limit, offset } = pageOf(query, DEFAULT_LIMIT, MAX_LIMIT);
    const { filter, order } = yield* insightFilters(project, query, viewer);
    const search = yield* searchText(query.search);
    const page = { limit, offset };
    const { count, rows, match } = yield* search === ""
      ? wholePage(filter, { ...page, order: order ?? NEWEST })
      : searchedPage(filter, search, page, order);
    const tiles = yield* (yield* Dashboards).tilesOf(
      projectId,
      rows.map((row) => row.id),
    );
    return {
      count,
      ...countedLinks(base, { limit, offset, count }),
      results: rows.map((row) => insightView(timezone, row, tiles, match)),
    };
  });

export const createInsight = (
  project: InTimezone,
  body: typeof InsightCreate.Type,
  caller: Caller,
) =>
  Effect.gen(function* createInsightRow() {
    const { projectId } = project;
    const query = yield* encodedQuery(
      body.query ?? null,
      "Creating an insight needs a query.",
    );
    const id = yield* (yield* Dashboards)
      .createInsight({
        projectId,
        shortId: yield* mintShortId,
        name: body.name ?? "",
        description: body.description ?? "",
        query,
        tags: tagsOf(body.tags ?? []),
        favorited: body.favorited ?? false,
        dashboardIds: body.dashboards ?? [],
        ...author(caller),
      })
      .pipe(Effect.catchTag("DashboardsUnknown", unknownDashboards));
    return yield* view(project, yield* find(projectId, String(id)));
  });

export const changeInsight = (
  project: InTimezone,
  id: string,
  body: typeof InsightUpdate.Type,
  caller: Caller,
) =>
  Effect.gen(function* patchInsight() {
    const { projectId } = project;
    const query =
      body.query === undefined
        ? undefined
        : yield* encodedQuery(
            body.query,
            "An insight needs a query. To keep the stored one, leave query out of the request.",
          );
    const target = yield* find(projectId, id, true);
    yield* (yield* Dashboards)
      .updateInsight(projectId, target.id, {
        name: body.name === null ? "" : body.name,
        description: body.description === null ? "" : body.description,
        query,
        tags: body.tags === undefined ? undefined : tagsOf(body.tags),
        favorited: body.favorited,
        deleted: body.deleted,
        dashboardIds: body.dashboards,
        ...author(caller),
      })
      .pipe(
        Effect.catchTags({
          DashboardsUnknown: unknownDashboards,
          InsightMissing: () => Effect.fail(insightNotFound()),
        }),
      );
    return yield* view(
      project,
      yield* find(projectId, String(target.id), true),
    );
  });

type Project = ProjectCaller["Service"];

interface InsightRequest {
  readonly params: { readonly id: string };
}

export const listInsightsAnswer = (
  { query }: Queried<"limit" | "offset" | (typeof INSIGHT_FILTERS)[number]>,
  project: Project,
) =>
  listInsights(
    project,
    {
      ...pageQuery(query),
      ...textParams(query, INSIGHT_FILTERS),
    },
    project.url,
    project.caller.userId,
  );

export const createInsightAnswer = (
  { payload }: { readonly payload: typeof InsightCreate.Type },
  project: Project,
) => createInsight(project, payload, project.caller);

export const getInsightAnswer = (
  { params }: InsightRequest,
  project: Project,
) => getInsight(project, params.id);

export const changeInsightAnswer = (
  {
    params,
    payload,
  }: InsightRequest & { readonly payload: typeof InsightUpdate.Type },
  project: Project,
) => changeInsight(project, params.id, payload, project.caller);
