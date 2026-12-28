import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

import { projects } from "./core.ts";
import { time } from "./time.ts";

export const eventCounts = sqliteTable(
  "event_counts",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    hour: time("hour").notNull(),
    event: text("event").notNull(),
    count: integer("count").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.hour, table.event] }),
  ],
);
