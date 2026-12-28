import { Effect, Layer, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import { Sql } from "../db/pg.ts";
import { ReleaseRecord, Releases } from "./releases.ts";
import type { NewRelease, ReleaseFilter, ReleasePage } from "./releases.ts";

const Id = Schema.Struct({ id: Schema.String });

const columns = (sql: Sql) => sql`
  id::text as id, project_id::float8 as "projectId", hash_id as "hashId",
  version, project, metadata, created_at as "createdAt"
`;

const filtered = (
  sql: Sql,
  { projectId, version, project }: ReleaseFilter,
) => sql`
  project_id = ${projectId}
  ${version === undefined ? sql`` : sql`and version = ${version}`}
  ${project === undefined ? sql`` : sql`and project = ${project}`}
`;

export const ReleasesPg = Layer.effect(
  Releases,
  Effect.map(Sql, (sql) =>
    Releases.of({
      byHash: (projectId, hashId) =>
        SqlSchema.findOneOption({
          Request: Schema.Void,
          Result: ReleaseRecord,
          execute: () => sql`
            select ${columns(sql)} from error_tracking_releases
            where project_id = ${projectId} and hash_id = ${hashId}
          `,
        })(),
      get: (projectId, id) =>
        SqlSchema.findOneOption({
          Request: Schema.Void,
          Result: ReleaseRecord,
          execute: () => sql`
            select ${columns(sql)} from error_tracking_releases
            where project_id = ${projectId} and id = ${id}::uuid
          `,
        })(),
      page: (page: ReleasePage) =>
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: ReleaseRecord,
          execute: () => sql`
            select ${columns(sql)} from error_tracking_releases
            where ${filtered(sql, page)}
            order by created_at desc, id
            limit ${page.limit} offset ${page.offset}
          `,
        })(),
      count: (filter) =>
        Effect.map(
          SqlSchema.findOne({
            Request: Schema.Void,
            Result: Schema.Struct({ count: Schema.Finite }),
            execute: () => sql`
              select count(*)::int as count from error_tracking_releases
              where ${filtered(sql, filter)}
            `,
          })(),
          ({ count }) => count,
        ),
      known: (projectId, ids) =>
        ids.length === 0
          ? Effect.succeed([])
          : Effect.map(
              SqlSchema.findAll({
                Request: Schema.Void,
                Result: Id,
                execute: () => sql`
                  select id::text as id from error_tracking_releases
                  where project_id = ${projectId} and id::text in ${sql.in(ids)}
                `,
              })(),
              (rows) => rows.map(({ id }) => id),
            ),
      create: (release: NewRelease) =>
        SqlSchema.findOneOption({
          Request: Schema.Void,
          Result: ReleaseRecord,
          execute: () => sql`
            insert into error_tracking_releases
              (project_id, hash_id, version, project, metadata)
            values (${release.projectId}, ${release.hashId}, ${release.version},
              ${release.project}, ${release.metadata === null ? null : JSON.stringify(release.metadata)}::jsonb)
            on conflict (project_id, hash_id) do nothing
            returning ${columns(sql)}
          `,
        })(),
    }),
  ),
);
