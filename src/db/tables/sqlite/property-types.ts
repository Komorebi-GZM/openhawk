import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

import { projects } from "./core.ts";
import { time } from "./time.ts";

export const propertyTypes = sqliteTable(
  "property_types",
  {
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id),
    name: text("name").notNull(),
    type: text("type").notNull(),
    firstReceivedAt: time("first_received_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.name] })],
);
