import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { createdAt, projects } from "./core.ts";

export const dashboards = pgTable(
  "dashboards",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    pinned: boolean("pinned").notNull().default(false),
    creationMode: text("creation_mode").notNull().default("default"),
    filters: jsonb("filters").notNull().default({}),
    createdById: text("created_by_id"),
    createdByEmail: text("created_by_email"),
    deleted: boolean("deleted").notNull().default(false),
    createdAt: createdAt(),
  },
  (table) => [
    index("dashboards_project_idx").on(table.projectId, table.deleted),
    uniqueIndex("dashboards_project_default_idx")
      .on(table.projectId)
      .where(sql`${table.creationMode} = 'template'`),
  ],
);

export const insights = pgTable(
  "insights",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    shortId: text("short_id").notNull(),
    name: text("name").notNull().default(""),
    description: text("description").notNull().default(""),
    query: jsonb("query"),
    tags: jsonb("tags").notNull().default([]),
    favorited: boolean("favorited").notNull().default(false),
    createdById: text("created_by_id"),
    createdByEmail: text("created_by_email"),
    lastModifiedById: text("last_modified_by_id"),
    lastModifiedByEmail: text("last_modified_by_email"),
    deleted: boolean("deleted").notNull().default(false),
    createdAt: createdAt(),
    lastModifiedAt: timestamp("last_modified_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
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

export const dashboardTiles = pgTable(
  "dashboard_tiles",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    dashboardId: bigint("dashboard_id", { mode: "number" })
      .notNull()
      .references(() => dashboards.id),
    insightId: bigint("insight_id", { mode: "number" })
      .notNull()
      .references(() => insights.id),
    layouts: jsonb("layouts").notNull().default({}),
    color: text("color"),
    deleted: boolean("deleted").notNull().default(false),
    hiddenWithInsight: boolean("hidden_with_insight").notNull().default(false),
  },
  (table) => [
    uniqueIndex("dashboard_tiles_insight_idx").on(
      table.dashboardId,
      table.insightId,
    ),
    index("dashboard_tiles_insight_lookup_idx").on(table.insightId),
  ],
);
