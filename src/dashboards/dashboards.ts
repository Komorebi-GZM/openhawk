import { Context, Data, Effect, Schema } from "effect";
import type { Option } from "effect";

import type { DatabaseFailure, QueryFailure } from "../db/failure.ts";
import type { Author } from "../projects/projects.ts";
import type { DashboardUpdate } from "../server/api/request-bodies.ts";
import { Timestamp } from "../server/api/row-schemas.ts";

const Filters = Schema.Record(Schema.String, Schema.Unknown);

export const DashboardRecord = Schema.Struct({
  id: Schema.Finite,
  name: Schema.String,
  description: Schema.String,
  pinned: Schema.Boolean,
  creationMode: Schema.String,
  filters: Filters,
  createdById: Schema.NullOr(Schema.String),
  createdByEmail: Schema.NullOr(Schema.String),
  deleted: Schema.Boolean,
  createdAt: Timestamp,
});
export type DashboardRecord = typeof DashboardRecord.Type;

export const InsightRecord = Schema.Struct({
  id: Schema.Finite,
  shortId: Schema.String,
  name: Schema.String,
  description: Schema.String,
  query: Schema.Unknown,
  tags: Schema.Array(Schema.String),
  favorited: Schema.Boolean,
  createdById: Schema.NullOr(Schema.String),
  createdByEmail: Schema.NullOr(Schema.String),
  lastModifiedById: Schema.NullOr(Schema.String),
  lastModifiedByEmail: Schema.NullOr(Schema.String),
  deleted: Schema.Boolean,
  createdAt: Timestamp,
  lastModifiedAt: Timestamp,
});
export type InsightRecord = typeof InsightRecord.Type;

export const InsightText = Schema.Struct({
  id: InsightRecord.fields.id,
  name: InsightRecord.fields.name,
  description: InsightRecord.fields.description,
  tags: InsightRecord.fields.tags,
});
export type InsightText = typeof InsightText.Type;

export const TileRecord = Schema.Struct({
  id: Schema.Finite,
  dashboardId: Schema.Finite,
  insightId: Schema.Finite,
  layouts: Schema.Unknown,
  color: Schema.NullOr(Schema.String),
  deleted: Schema.Boolean,
});
export type TileRecord = typeof TileRecord.Type;

export interface NewDashboard extends Author {
  readonly projectId: number;
  readonly name: string;
  readonly description: string;
  readonly pinned: boolean;
  readonly filters: DashboardRecord["filters"];
  readonly copyOf: number | null;
}

export const creationMode = ({ copyOf }: NewDashboard) =>
  copyOf === null ? "default" : "duplicate";

export const savedFilters = ({
  date_from: from,
}: DashboardRecord["filters"]): DashboardRecord["filters"] =>
  typeof from === "string" && from !== "" ? { date_from: from } : {};

export type DashboardChanges = typeof DashboardUpdate.Type;
type TileChange = NonNullable<DashboardChanges["tiles"]>[number];

interface Between {
  readonly after: string | null;
  readonly before: string | null;
}

export interface InsightFilter {
  readonly projectId: number;
  readonly shortId: string | null;
  readonly dashboardIds: readonly number[] | null;
  readonly ids: readonly number[] | null;
  readonly createdByIds: readonly string[] | null;
  readonly tags: readonly string[] | null;
  readonly favorited: boolean;
  readonly created: Between;
  readonly modified: Between;
}

export interface Page {
  readonly limit: number;
  readonly offset: number;
}

export interface InsightOrder {
  readonly field: "createdAt" | "lastModifiedAt" | "name";
  readonly descending: boolean;
}

export interface InsightPage extends Page {
  readonly order: InsightOrder;
}

export interface InsightRef {
  readonly projectId: number;
  readonly id: number | null;
  readonly shortId: string;
  readonly withDeleted: boolean;
}

export interface NewInsight extends Author {
  readonly projectId: number;
  readonly shortId: string;
  readonly name: string;
  readonly description: string;
  readonly query: string;
  readonly tags: readonly string[];
  readonly favorited: boolean;
  readonly dashboardIds: readonly number[];
}

export interface InsightChanges extends Author {
  readonly name: string | undefined;
  readonly description: string | undefined;
  readonly query: string | undefined;
  readonly tags: readonly string[] | undefined;
  readonly favorited: boolean | undefined;
  readonly deleted: boolean | undefined;
  readonly dashboardIds: readonly number[] | undefined;
}

export class DashboardMissing extends Data.TaggedError("DashboardMissing") {}
export class TilesRepeated extends Data.TaggedError("TilesRepeated") {}
export class TilesUnknown extends Data.TaggedError("TilesUnknown")<{
  readonly ids: readonly number[];
}> {}
export class TilesUnplaced extends Data.TaggedError("TilesUnplaced") {}
export class InsightMissing extends Data.TaggedError("InsightMissing") {}
export class DashboardsUnknown extends Data.TaggedError("DashboardsUnknown")<{
  readonly ids: readonly number[];
}> {}

export const DASHBOARD_SETTINGS = [
  "primary_dashboard",
  "home_tab_dashboard",
] as const;

type DashboardFields = Pick<
  DashboardRecord,
  "name" | "description" | "pinned" | "filters" | "deleted"
>;

export const changeable = <Row extends DashboardFields>(
  row: Row | undefined,
  changes: DashboardChanges,
) =>
  row === undefined || (row.deleted && changes.deleted !== false)
    ? Effect.fail(new DashboardMissing())
    : Effect.succeed(row);

const mergedLayouts = (stored: unknown, sent: TileChange["layouts"]) => ({
  ...(typeof stored === "object" ? stored : {}),
  ...sent,
});

export const planDashboard = (
  row: DashboardFields,
  tiles: readonly Omit<TileRecord, "dashboardId" | "insightId">[],
  body: DashboardChanges,
) => {
  const changes = body.tiles ?? [];
  const byId = new Map(tiles.map((tile) => [tile.id, tile]));
  if (new Set(changes.map(({ id }) => id)).size !== changes.length) {
    return Effect.fail(new TilesRepeated());
  }
  const unknown = changes.filter(({ id }) => !byId.has(id));
  if (unknown.length > 0) {
    return Effect.fail(new TilesUnknown({ ids: unknown.map(({ id }) => id) }));
  }
  const unplaced = changes.some(({ id, layouts }) => {
    const merged = mergedLayouts(byId.get(id)?.layouts, layouts);
    return "xs" in merged && !("sm" in merged);
  });
  if (unplaced) {
    return Effect.fail(new TilesUnplaced());
  }
  return Effect.succeed({
    dashboard: {
      name: body.name ?? row.name,
      description: body.description ?? row.description,
      pinned: body.pinned ?? row.pinned,
      filters: JSON.stringify(savedFilters(body.filters ?? row.filters)),
      deleted: body.deleted ?? row.deleted,
    },
    deletesInsights: body.deleted === true && body.delete_insights === true,
    restoresInsights: row.deleted && body.deleted === false,
    tiles: changes.map((change) => {
      const tile = byId.get(change.id);
      return {
        id: change.id,
        layouts: JSON.stringify(mergedLayouts(tile?.layouts, change.layouts)),
        color:
          change.color === undefined ? (tile?.color ?? null) : change.color,
        deleted: change.deleted ?? tile?.deleted ?? false,
        staysHidden: change.deleted === undefined,
      };
    }),
  });
};

type Answer<Value> = Effect.Effect<Value, QueryFailure>;
type Count = Effect.Effect<number, DatabaseFailure>;

export class Dashboards extends Context.Service<
  Dashboards,
  {
    readonly page: (
      projectId: number,
      page: Page,
    ) => Answer<readonly DashboardRecord[]>;
    readonly count: (projectId: number) => Count;
    readonly get: (
      projectId: number,
      id: number,
      withDeleted: boolean,
    ) => Answer<Option.Option<DashboardRecord>>;
    readonly tiles: (
      projectId: number,
      id: number,
    ) => Answer<readonly TileRecord[]>;
    readonly create: (
      dashboard: NewDashboard,
    ) => Effect.Effect<number, DatabaseFailure>;
    readonly update: (
      projectId: number,
      id: number,
      changes: DashboardChanges,
    ) => Effect.Effect<
      void,
      | DatabaseFailure
      | DashboardMissing
      | TilesRepeated
      | TilesUnknown
      | TilesUnplaced
    >;
    readonly insightPage: (
      filter: InsightFilter,
      page: InsightPage,
    ) => Answer<readonly InsightRecord[]>;
    readonly countInsights: (filter: InsightFilter) => Count;
    readonly insightTexts: (
      filter: InsightFilter,
    ) => Answer<readonly InsightText[]>;
    readonly insight: (ref: InsightRef) => Answer<Option.Option<InsightRecord>>;
    readonly insights: (
      projectId: number,
      ids: readonly number[],
    ) => Answer<readonly InsightRecord[]>;
    readonly tilesOf: (
      projectId: number,
      insightIds: readonly number[],
    ) => Answer<readonly TileRecord[]>;
    readonly createInsight: (
      insight: NewInsight,
    ) => Effect.Effect<number, DatabaseFailure | DashboardsUnknown>;
    readonly updateInsight: (
      projectId: number,
      id: number,
      changes: InsightChanges,
    ) => Effect.Effect<
      void,
      DatabaseFailure | DashboardsUnknown | InsightMissing
    >;
  }
>()("openhawk/Dashboards") {}
