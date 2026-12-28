import { isNull, sql } from "drizzle-orm";

import { projects } from "../db/tables/sqlite/core.ts";
import { projectArrivals } from "../db/tables/sqlite/first-run.ts";

export const live = isNull(projects.deletingAt);

export const record = {
  id: projects.id,
  uuid: projects.uuid,
  token: projects.token,
  name: projects.name,
  anonymizeIps: projects.anonymizeIps,
  replayRetentionDays: projects.replayRetentionDays,
  settings: projects.settings,
  ingestedEvent: sql`exists (
    select 1 from ${projectArrivals}
    where ${projectArrivals.projectId} = ${projects.id}
  )`
    .mapWith(Boolean)
    .as("ingested_event"),
  createdAt: projects.createdAt,
  updatedAt: projects.updatedAt,
  deletingAt: projects.deletingAt,
};
