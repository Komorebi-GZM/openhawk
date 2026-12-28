import { integer, sqliteTable } from "drizzle-orm/sqlite-core";

import { projects } from "./core.ts";
import { time } from "./time.ts";

export const projectArrivals = sqliteTable("project_arrivals", {
  projectId: integer("project_id")
    .primaryKey()
    .references(() => projects.id),
  eventsFirstAt: time("events_first_at").notNull(),
});
