import {
  bigint,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

import { projects } from "./core.ts";

export const propertyTypes = pgTable(
  "property_types",
  {
    projectId: bigint("project_id", { mode: "number" })
      .notNull()
      .references(() => projects.id),
    name: text("name").notNull(),
    type: text("type").notNull(),
    firstReceivedAt: timestamp("first_received_at", {
      withTimezone: true,
    }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.name] })],
);
