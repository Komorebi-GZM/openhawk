import { Effect, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import type { Sql } from "../db/pg.ts";
import type { Author, StarterInsight } from "../projects/projects.ts";
import type { NewInsight } from "./dashboards.ts";

const Id = Schema.Struct({ id: Schema.Finite });

const NO_AUTHOR: Author = { authorId: null, authorEmail: null };

const insertDefaultDashboard = (sql: Sql, projectId: number) =>
  SqlSchema.findOne({
    Request: Schema.Void,
    Result: Id,
    execute: () => sql`
      insert into dashboards (project_id, name, description, creation_mode)
      values (${projectId}, 'Dashboard', '', 'template')
      returning id::float8 as id
    `,
  })();

export const insertInsight = (
  sql: Sql,
  row: Omit<NewInsight, "dashboardIds">,
) =>
  Effect.map(
    SqlSchema.findOne({
      Request: Schema.Void,
      Result: Id,
      execute: () => sql`
        insert into insights (project_id, short_id, name, description, query,
          tags, favorited, created_by_id, created_by_email, last_modified_by_id,
          last_modified_by_email)
        values (${row.projectId}, ${row.shortId}, ${row.name},
          ${row.description}, ${row.query}::jsonb,
          ${JSON.stringify(row.tags)}::jsonb, ${row.favorited}, ${row.authorId},
          ${row.authorEmail}, ${row.authorId}, ${row.authorEmail})
        returning id::float8 as id
      `,
    })(),
    ({ id }) => id,
  );

export const provisionDashboard =
  (sql: Sql) =>
  (
    projectId: number,
    starters: readonly StarterInsight[],
    author: Author = NO_AUTHOR,
  ) =>
    Effect.gen(function* provisionDefault() {
      const dashboard = yield* insertDefaultDashboard(sql, projectId);
      yield* Effect.forEach(starters, ({ layouts, ...insight }) =>
        Effect.flatMap(
          insertInsight(sql, {
            projectId,
            description: "",
            tags: [],
            favorited: false,
            ...insight,
            ...author,
          }),
          (insightId) => sql`
            insert into dashboard_tiles (project_id, dashboard_id, insight_id, layouts)
            values (${projectId}, ${dashboard.id}, ${insightId}, ${layouts}::jsonb)
          `,
        ),
      );
    });
