import { bigint, pgTable, timestamp } from "drizzle-orm/pg-core";

import { projects } from "./core.ts";

export const projectArrivals = pgTable("project_arrivals", {
  projectId: bigint("project_id", { mode: "number" })
    .primaryKey()
    .references(() => projects.id),
  eventsFirstAt: timestamp("events_first_at", {
    withTimezone: true,
  }).notNull(),
});
