import { Effect, Option } from "effect";

import { Dashboards, savedFilters } from "../../dashboards/dashboards.ts";
import type {
  DashboardChanges,
  DashboardRecord,
  Page,
} from "../../dashboards/dashboards.ts";
import { requireScope } from "./auth.ts";
import type { Caller } from "./auth.ts";
import { author, dashboardDetail, dashboardListed } from "./dashboard-views.ts";
import type { InTimezone, ProjectCaller } from "./envelope.ts";
import { invalidInput, notFound } from "./errors.ts";
import { bestMatches } from "./insight-search.ts";
import type { PageQuery, Queried } from "./pagination.ts";
import {
  countedLinks,
  pageOf,
  pageQuery,
  searchText,
  textParams,
} from "./pagination.ts";
import type { DashboardCreate, DashboardUpdate } from "./request-bodies.ts";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const GENERATED = "Generated Dashboard";

const detail = (project: InTimezone, row: DashboardRecord) =>
  Effect.gen(function* dashboardDetailOf() {
    const { projectId } = project;
    const store = yield* Dashboards;
    const tiles = yield* store.tiles(projectId, row.id);
    const insights = yield* store.insights(
      projectId,
      tiles.map((tile) => tile.insightId),
    );
    const insightTiles = yield* store.tilesOf(
      projectId,
      insights.map((insight) => insight.id),
    );
    return dashboardDetail(project, row, tiles, insights, insightTiles);
  });

const dashboardNotFound = () => notFound("Dashboard not found.");

const find = (projectId: number, id: string, withDeleted = false) =>
  Effect.gen(function* dashboardOr404() {
    if (!/^\d{1,15}$/u.test(id)) {
      return yield* dashboardNotFound();
    }
    const row = yield* (yield* Dashboards).get(
      projectId,
      Number(id),
      withDeleted,
    );
    return Option.isSome(row) ? row.value : yield* dashboardNotFound();
  });

export const getDashboard = (project: InTimezone, id: string) =>
  Effect.flatMap(find(project.projectId, id), (row) => detail(project, row));

const FILTERS = [
  "created_by",
  "creation_mode",
  "exclude_generated",
  "pinned",
  "search",
  "tags",
] as const;
type Filters = Partial<Record<(typeof FILTERS)[number], string>>;

const EVERY = { limit: Number.MAX_SAFE_INTEGER, offset: 0 };

const matching = (projectId: number, asked: Filters) =>
  Effect.gen(function* findDashboards() {
    const {
      created_by: creator = "",
      creation_mode: mode = "",
      tags = "",
    } = asked;
    const search = yield* searchText(asked.search);
    const every = yield* (yield* Dashboards).page(projectId, EVERY);
    const kept = every.filter(
      (row) =>
        (creator === "" || row.createdById === creator) &&
        (mode === "" || row.creationMode === mode) &&
        (asked.pinned !== "true" || row.pinned) &&
        (asked.exclude_generated !== "true" ||
          !row.name.startsWith(GENERATED)) &&
        (tags === "" || tags === "[]"),
    );
    if (search === "") {
      return { rows: kept, match: null };
    }
    const { found, match } = bestMatches(kept, search);
    return { rows: found.map(({ row }) => row), match };
  });

const pageMatching = (projectId: number, asked: Filters, page: Page) =>
  Effect.gen(function* listDashboardPage() {
    if (Object.values(asked).every((value) => value === "")) {
      const store = yield* Dashboards;
      return {
        count: yield* store.count(projectId),
        rows: yield* store.page(projectId, page),
        match: null,
      };
    }
    const { rows, match } = yield* matching(projectId, asked);
    return {
      count: rows.length,
      rows: rows.slice(page.offset, page.offset + page.limit),
      match,
    };
  });

export const listDashboards = (
  projectId: number,
  query: PageQuery & Filters,
  base: URL,
) =>
  Effect.gen(function* listed() {
    const { limit, offset } = pageOf(query, DEFAULT_LIMIT, MAX_LIMIT);
    const { count, rows, match } = yield* pageMatching(
      projectId,
      textParams(query, FILTERS),
      { limit, offset },
    );
    return {
      count,
      ...countedLinks(base, { limit, offset, count }),
      results: rows.map((row) => dashboardListed(projectId, row, match)),
    };
  });

export const createDashboard = (
  project: InTimezone,
  body: typeof DashboardCreate.Type,
  caller: Caller,
) =>
  Effect.gen(function* insertNewDashboard() {
    const { projectId } = project;
    const store = yield* Dashboards;
    const filters = savedFilters(body.filters ?? {});
    const copied = body.use_dashboard ?? null;
    const source =
      copied === null
        ? Option.none<DashboardRecord>()
        : yield* store.get(projectId, copied, false);
    if (copied !== null && Option.isNone(source)) {
      return yield* invalidInput("Invalid value provided", "use_dashboard");
    }
    const copy = Option.getOrUndefined(source);
    const id = yield* store.create({
      projectId,
      name: body.name ?? "",
      description: body.description ?? "",
      pinned: body.pinned ?? false,
      filters:
        Object.keys(filters).length === 0 ? (copy?.filters ?? {}) : filters,
      copyOf: copy?.id ?? null,
      ...author(caller),
    });
    return yield* detail(project, yield* find(projectId, String(id)));
  });

export const changeDashboard = (
  project: InTimezone,
  id: string,
  changes: DashboardChanges,
) =>
  Effect.gen(function* patchDashboard() {
    const { projectId } = project;
    const target = yield* find(projectId, id, true);
    yield* (yield* Dashboards).update(projectId, target.id, changes).pipe(
      Effect.catchTags({
        DashboardMissing: () => Effect.fail(dashboardNotFound()),
        TilesRepeated: () =>
          Effect.fail(invalidInput("Each tile may appear once.", "tiles")),
        TilesUnknown: ({ ids }) =>
          Effect.fail(
            invalidInput(
              `Tile IDs not found on this dashboard: ${ids.join(", ")}`,
              "tiles",
            ),
          ),
        TilesUnplaced: () =>
          Effect.fail(invalidInput("This field is required.", "layouts__sm")),
      }),
    );
    return yield* detail(project, yield* find(projectId, id, true));
  });

type Project = ProjectCaller["Service"];

interface DashboardRequest {
  readonly params: { readonly id: string };
}

export const listDashboardsAnswer = (
  { query }: Queried<"limit" | "offset" | (typeof FILTERS)[number]>,
  { projectId, url }: Project,
) =>
  listDashboards(
    projectId,
    { ...pageQuery(query), ...textParams(query, FILTERS) },
    url,
  );

export const createDashboardAnswer = (
  { payload }: { readonly payload: typeof DashboardCreate.Type },
  project: Project,
) => createDashboard(project, payload, project.caller);

export const getDashboardAnswer = (
  { params }: DashboardRequest,
  project: Project,
) => getDashboard(project, params.id);

export const changeDashboardAnswer = (
  {
    params,
    payload,
  }: DashboardRequest & { readonly payload: typeof DashboardUpdate.Type },
  project: Project,
) =>
  Effect.gen(function* changeWithInsights() {
    if (payload.deleted === true && payload.delete_insights === true) {
      yield* requireScope(project.caller, "insight:write");
    }
    return yield* changeDashboard(project, params.id, payload);
  });
