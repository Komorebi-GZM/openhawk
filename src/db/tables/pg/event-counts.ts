import {
  bigint,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

import { projects } from "./core.ts";

export const eventCounts = pgTable(
  "event_counts",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    hour: timestamp("hour", { withTimezone: true }).notNull(),
    event: text("event").notNull(),
    count: bigint("count", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.hour, table.event] }),
  ],
);
