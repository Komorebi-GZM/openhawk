import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";

import type {
  DashboardRecord,
  InsightRecord,
  TileRecord,
} from "../../dashboards/dashboards.ts";
import type { Caller } from "./auth.ts";
import type { InTimezone } from "./envelope.ts";
import { iso } from "./row-schemas.ts";

const userBasic = (id: string | null, email: string | null) =>
  id === null && email === null
    ? null
    : {
        id: null,
        uuid: id,
        distinct_id: id,
        first_name: "",
        last_name: "",
        email,
      };

export const author = (caller: Caller) => ({
  authorId: caller.userId,
  authorEmail: caller.email,
});

export const insightView = (
  timezone: string,
  row: InsightRecord,
  tiles: readonly TileRecord[],
  match: "exact" | "similar" | null = null,
) => {
  const own = tiles.filter((tile) => tile.insightId === row.id);
  return {
    id: row.id,
    short_id: row.shortId,
    name: row.name || null,
    derived_name: null,
    description: row.description || null,
    query: row.query,
    order: null,
    deleted: row.deleted,
    dashboards: own
      .filter((tile) => !tile.deleted)
      .map((tile) => tile.dashboardId),
    dashboard_tiles: own.map((tile) => ({
      id: tile.id,
      dashboard_id: tile.dashboardId,
      deleted: tile.deleted,
    })),
    result: null,
    last_refresh: null,
    is_cached: false,
    columns: null,
    hasMore: null,
    hogql: null,
    query_status: null,
    types: null,
    created_at: iso(row.createdAt),
    created_by: userBasic(row.createdById, row.createdByEmail),
    last_modified_at: iso(row.lastModifiedAt),
    last_modified_by: userBasic(row.lastModifiedById, row.lastModifiedByEmail),
    updated_at: iso(row.lastModifiedAt),
    favorited: row.favorited,
    saved: true,
    tags: row.tags,
    user_access_level: "editor",
    timezone,
    action_names: null,
    alerts: [],
    cache_target_age: null,
    filter_override_context: null,
    is_sample: false,
    last_viewed_at: null,
    next_allowed_client_refresh: null,
    query_scan: null,
    resolved_compare_date_range: null,
    resolved_date_range: null,
    search_match_type: match,
    warnings: null,
  };
};

const dashboardBasic = (projectId: number, row: DashboardRecord) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  pinned: row.pinned,
  created_at: iso(row.createdAt),
  created_by: userBasic(row.createdById, row.createdByEmail),
  last_accessed_at: null,
  last_viewed_at: null,
  last_refresh: null,
  file_system_id: null,
  file_system_path: null,
  folder: null,
  team_id: projectId,
  is_shared: false,
  deleted: row.deleted,
  creation_mode: row.creationMode,
  tags: [],
  user_access_level: "editor",
});

export const dashboardListed = (
  projectId: number,
  row: DashboardRecord,
  match: "exact" | "similar" | null,
) => ({
  ...dashboardBasic(projectId, row),
  search_match_type: match,
});

export const dashboardDetail = (
  { projectId, timezone }: InTimezone,
  row: DashboardRecord,
  tiles: readonly TileRecord[],
  insights: readonly InsightRecord[],
  insightTiles: readonly TileRecord[],
) => ({
  ...dashboardBasic(projectId, row),
  filters: row.filters,
  variables: {},
  persisted_filters: Object.keys(row.filters).length === 0 ? null : row.filters,
  persisted_variables: null,
  customization: {},
  skipped_insights: [],
  tiles: tiles.flatMap((tile, order) => {
    const insight = insights.find((each) => each.id === tile.insightId);
    return insight === undefined
      ? []
      : [
          {
            id: tile.id,
            insight: insightView(timezone, insight, insightTiles),
            text: null,
            layouts: tile.layouts,
            color: tile.color,
            order,
            last_refresh: null,
            is_cached: false,
          },
        ];
  }),
});

const SHORT_ID_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export const mintShortId = Effect.map(
  SecureRandom.SecureRandom.use((random) => random.randomBytes(8)),
  (bytes) =>
    Array.from(
      bytes,
      (byte) => SHORT_ID_ALPHABET[byte % SHORT_ID_ALPHABET.length] ?? "0",
    ).join(""),
);
