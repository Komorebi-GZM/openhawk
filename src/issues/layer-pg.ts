import { Effect, Layer, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import { likePattern, Sql } from "../db/pg.ts";
import { lockActiveProject } from "../server/storage/erasure-fences.ts";
import {
  IssueKey,
  IssueRecord,
  Issues,
  LISTED_TEXT_CHARS,
  MentionedIssue,
  RankedIssue,
  versionToCheck,
} from "./issues.ts";
import type {
  IssueListing,
  IssueMatch,
  IssuePage,
  IssueUpdate,
} from "./issues.ts";

const Erased = Schema.Struct({
  distinctId: Schema.String,
  through: Schema.String,
});

const retentionFloor = (sql: Sql, projectId: number) => sql`(
  select greatest(r.expired_before, now() - make_interval(days => p.event_retention_days))
  from projects p left join basin_retention r on r.project_id = p.id
  where p.id = ${projectId}
)`;

const textVersion = (sql: Sql, projectId: number) =>
  sql`coalesce((select erasure_epoch from basin_identity_state
    where project_id = ${projectId}), 0)`;

const TEXTS = {
  full: (sql: Sql, column: string) => sql`${sql(column)}`,
  listed: (sql: Sql, column: string) => {
    const suffix = sql`'… [truncated from ' || length(${sql(column)}) || ' chars]'`;
    return sql`case when length(${sql(column)}) <= ${LISTED_TEXT_CHARS} then ${sql(column)}
      else left(${sql(column)}, ${LISTED_TEXT_CHARS} - length(${suffix})) || ${suffix} end`;
  },
  searched: (sql: Sql, column: string) =>
    sql`left(${sql(column)}, ${LISTED_TEXT_CHARS})`,
};

const title = (sql: Sql, projectId: number, text: keyof typeof TEXTS) => sql`
  case when name_edited or first_seen >= ${retentionFloor(sql, projectId)}
    then ${TEXTS[text](sql, "name")} end as name,
  case when description_edited or first_seen >= ${retentionFloor(sql, projectId)}
    then ${TEXTS[text](sql, "description")} end as description
`;

const ranked = (sql: Sql) =>
  sql`fingerprint, id::text as id, severity, first_seen as "firstSeen"`;

const columns = (sql: Sql, projectId: number, text: keyof typeof TEXTS) => sql`
  ${ranked(sql)}, ${title(sql, projectId, text)}, status,
  name_edited as "nameEdited", description_edited as "descriptionEdited",
  last_seen as "lastSeen",
  resolved_at as "resolvedAt", resolved_until as "resolvedUntil",
  occurrences::text as occurrences,
  ${textVersion(sql, projectId)}::float8 as "textVersion"
`;

const listed = (
  sql: Sql,
  { projectId, status, seenSince }: IssueListing,
) => sql`
  from error_issues
  where project_id = ${projectId}
    ${status === null ? sql`` : sql`and status = ${status}`}
    ${seenSince === null ? sql`` : sql`and last_seen >= ${seenSince}::timestamptz`}
    and last_seen >= ${retentionFloor(sql, projectId)}
`;

const matched = (
  sql: Sql,
  { projectId, fingerprints, status, firstSeenAfter }: IssueMatch,
) => sql`
  from error_issues
  where project_id = ${projectId}
    and fingerprint in ${sql.in(fingerprints)}
    ${status === null ? sql`` : sql`and status = ${status}`}
    ${firstSeenAfter === null ? sql`` : sql`and first_seen > ${firstSeenAfter}::timestamptz`}
`;

const update = (sql: Sql) => (request: IssueUpdate) => {
  const { projectId, id, changes } = request;
  const version = versionToCheck(request) ?? null;
  const { severity, name, description } = changes;
  const until = changes.resolved_until ?? null;
  const status = sql`coalesce(${changes.status ?? null}::text, status)`;
  const save = sql`
      update error_issues set
        status = ${status},
        severity = case when ${severity !== undefined}
          then ${severity ?? null}::text else severity end,
        name = case when ${name !== undefined}
          then ${name ?? null}::text else name end,
        description = case when ${description !== undefined}
          then ${description ?? null}::text else description end,
        name_edited = name_edited or ${name !== undefined},
        description_edited = description_edited or ${description !== undefined},
        resolved_at = case
          when ${status} = status then resolved_at
          when ${status} = 'resolved' then now()
          else null end,
        resolved_until = case
          when ${status} <> 'resolved' then null
          when ${until}::text is not null then ${until}::text
          when status = 'resolved' then resolved_until
          else 'next_occurrence' end
      where project_id = ${projectId} and id = ${id}::uuid
        and (${version}::bigint is null
          or ${textVersion(sql, projectId)} = ${version})
      returning id
    `;
  return Effect.map(
    version === null
      ? save
      : sql.withTransaction(
          Effect.andThen(lockActiveProject(sql, projectId), save),
        ),
    (rows) => rows.length > 0,
  );
};

export const IssuesPg = Layer.effect(
  Issues,
  Effect.map(Sql, (sql) =>
    Issues.of({
      page: (page: IssuePage) =>
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: IssueRecord,
          execute: () => sql`
            select ${columns(sql, page.projectId, "listed")} ${listed(sql, page)}
            order by ${
              page.newestFirst === true
                ? sql`created_at desc, id desc`
                : sql`last_seen desc, id desc`
            }
            limit ${page.limit} offset ${page.offset}
          `,
        })(),
      count: (listing) =>
        Effect.map(
          SqlSchema.findOne({
            Request: Schema.Void,
            Result: Schema.Struct({ count: Schema.Finite }),
            execute: () =>
              sql`select count(*)::int as count ${listed(sql, listing)}`,
          })(),
          ({ count }) => count,
        ),
      any: (projectId) =>
        Effect.map(
          SqlSchema.findOne({
            Request: Schema.Void,
            Result: Schema.Struct({ found: Schema.Boolean }),
            execute: () => sql`
              select exists (
                select 1 from error_issues where project_id = ${projectId}
              ) as found
            `,
          })(),
          ({ found }) => found,
        ),
      get: (projectId, id) =>
        SqlSchema.findOneOption({
          Request: Schema.Void,
          Result: IssueRecord,
          execute: () => sql`
            select ${columns(sql, projectId, "full")} from error_issues
            where project_id = ${projectId} and id = ${id}::uuid
              and last_seen >= ${retentionFloor(sql, projectId)}
          `,
        })(),
      update: update(sql),
      ranked: (match) =>
        match.fingerprints.length === 0
          ? Effect.succeed([])
          : SqlSchema.findAll({
              Request: Schema.Void,
              Result: RankedIssue,
              execute: () => sql`select ${ranked(sql)} ${matched(sql, match)}`,
            })(),
      matching: (match) =>
        match.fingerprints.length === 0
          ? Effect.succeed([])
          : SqlSchema.findAll({
              Request: Schema.Void,
              Result: IssueRecord,
              execute: () => sql`
                select ${columns(sql, match.projectId, "listed")} ${matched(sql, match)}
              `,
            })(),
      mentioning: ({ firstSeenAfter, words, id, after, limit, ...listing }) =>
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: MentionedIssue,
          execute: () => sql`
            select * from (
              select ${ranked(sql)}, ${title(sql, listing.projectId, "searched")}
                ${listed(sql, listing)}
                ${after === null ? sql`` : sql`and fingerprint > ${after}`}
                ${firstSeenAfter === null ? sql`` : sql`and first_seen > ${firstSeenAfter}::timestamptz`}
            ) shown
            where id = ${id}::text or not exists (
              select 1 from jsonb_array_elements_text(${JSON.stringify(words.map((word) => likePattern(word)))}::jsonb) word
              where coalesce(name, '') not ilike word and coalesce(description, '') not ilike word
            )
            order by fingerprint limit ${limit}
          `,
        })(),
      byFingerprint: (projectId, fingerprints) =>
        fingerprints.length === 0
          ? Effect.succeed([])
          : SqlSchema.findAll({
              Request: Schema.Void,
              Result: IssueKey,
              execute: () => sql`
                select fingerprint, id::text as id from error_issues
                where project_id = ${projectId}
                  and fingerprint in ${sql.in(fingerprints)}
              `,
            })(),
      profilesErasedThrough: (projectId, distinctIds) =>
        distinctIds.length === 0
          ? Effect.succeed(new Map())
          : Effect.map(
              SqlSchema.findAll({
                Request: Schema.Void,
                Result: Erased,
                execute: () => sql`
                  select distinct_id as "distinctId",
                    to_char(profiles_through at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as through
                  from basin_erasure
                  where project_id = ${projectId}
                    and distinct_id in ${sql.in(distinctIds)}
                    and profile_generation > 0
                    and profiles_through is not null
                `,
              })(),
              (rows) =>
                new Map(
                  rows.map(({ distinctId, through }) => [distinctId, through]),
                ),
            ),
    }),
  ),
);
