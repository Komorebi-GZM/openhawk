import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

import { createdAt, projects } from "./core.ts";
import { now, time } from "./time.ts";

export const dashboards = sqliteTable(
  "dashboards",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    creationMode: text("creation_mode").notNull().default("default"),
    filters: text("filters", { mode: "json" }).notNull().default({}),
    createdById: text("created_by_id"),
    createdByEmail: text("created_by_email"),
    deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
  },
  (table) => [
    index("dashboards_project_idx").on(table.projectId, table.deleted),
    uniqueIndex("dashboards_project_default_idx")
      .on(table.projectId)
      .where(sql`${table.creationMode} = 'template'`),
  ],
);

export const insights = sqliteTable(
  "insights",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    shortId: text("short_id").notNull(),
    name: text("name").notNull().default(""),
    description: text("description").notNull().default(""),
    query: text("query", { mode: "json" }),
    tags: text("tags", { mode: "json" }).notNull().default([]),
    favorited: integer("favorited", { mode: "boolean" })
      .notNull()
      .default(false),
    createdById: text("created_by_id"),
    createdByEmail: text("created_by_email"),
    lastModifiedById: text("last_modified_by_id"),
    lastModifiedByEmail: text("last_modified_by_email"),
    deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
    lastModifiedAt: time("last_modified_at").notNull().default(now),
  },
  (table) => [
    uniqueIndex("insights_short_id_idx").on(table.projectId, table.shortId),
    index("insights_project_idx").on(
      table.projectId,
      table.deleted,
      table.lastModifiedAt,
    ),
  ],
);

export const dashboardTiles = sqliteTable(
  "dashboard_tiles",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    dashboardId: integer("dashboard_id")
      .notNull()
      .references(() => dashboards.id),
    insightId: integer("insight_id")
      .notNull()
      .references(() => insights.id),
    layouts: text("layouts", { mode: "json" }).notNull().default({}),
    color: text("color"),
    deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
    hiddenWithInsight: integer("hidden_with_insight", { mode: "boolean" })
      .notNull()
      .default(false),
  },
  (table) => [
    uniqueIndex("dashboard_tiles_insight_idx").on(
      table.dashboardId,
      table.insightId,
    ),
    index("dashboard_tiles_insight_lookup_idx").on(table.insightId),
  ],
);
