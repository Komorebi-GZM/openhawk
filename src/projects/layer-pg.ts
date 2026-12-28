import { Effect, Layer, Option, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import { provisionDashboard } from "../dashboards/layer-pg-provision.ts";
import { isTakenIn, isUniqueViolation } from "../db/failure.ts";
import { Sql } from "../db/pg.ts";
import { Timestamp } from "../server/api/row-schemas.ts";
import {
  CaptureRow,
  currentSecond,
  DEFAULT_NAME_KEY,
  nameKey,
  NameTaken,
  nextDefaultName,
  LiveProject,
  ProjectRecord,
  Projects,
  RecordingRow,
  TokenRow,
  TokenTaken,
  withoutCase,
} from "./projects.ts";
import type {
  NewProject,
  ProjectChanges,
  ProjectFilter,
  ProjectPage,
} from "./projects.ts";

const Id = Schema.Struct({ id: Schema.Finite });
const NameKey = Schema.Struct({ nameKey: Schema.String });

const bigints = (values: readonly number[]) => `{${values.join(",")}}`;

const captureReads = (sql: Sql) => ({
  byToken: SqlSchema.findAll({
    Request: Schema.String,
    Result: TokenRow,
    execute: (key) => sql`
        select id::text as id, token_digest as digest,
          anonymize_ips as "anonymizeIps", settings
        from projects where token_digest = ${key} and deleting_at is null
      `,
  }),
  forRecording: (digest: string, sessions: readonly string[]) =>
    SqlSchema.findAll({
      Request: Schema.String,
      Result: RecordingRow,
      execute: (key) => sql`
          select id::text as id, token_digest as digest,
            anonymize_ips as "anonymizeIps", settings,
            coalesce((
              select jsonb_agg(d.session_id)
              from replay_erasures d
              where d.project_id=projects.id
                and d.session_id in (select jsonb_array_elements_text(${JSON.stringify(sessions)}::jsonb))
            ),'[]'::jsonb) as erased
          from projects where token_digest = ${key} and deleting_at is null
        `,
    })(digest),
  forCapture: (
    digests: readonly string[],
    sessions: Readonly<Record<string, readonly string[]>> | null,
  ) => {
    const requested = sessions === null ? null : JSON.stringify(sessions);
    return SqlSchema.findAll({
      Request: Schema.Array(Schema.String),
      Result: CaptureRow,
      execute: (values) => sql`
          select id::text as id, token_digest as digest,
            anonymize_ips as "anonymizeIps",
            case when ${requested === null} then '[]'::jsonb else coalesce((select jsonb_agg(s.session_id)
                from jsonb_array_elements_text(${requested}::jsonb -> projects.token_digest) as s(session_id)
                join replay_erasures d on d.project_id=projects.id and d.session_id=s.session_id
            ),'[]'::jsonb) end as erased,
            settings ? 'session_recording_opt_in' as "recordingSet",
            settings -> 'session_recording_opt_in' as "recordingOptIn"
          from projects
          where token_digest in ${sql.in(values)} and deleting_at is null
        `,
    })(digests);
  },
  erasedSessions: (projectId: number, sessions: readonly string[]) =>
    Effect.map(
      SqlSchema.findAll({
        Request: Schema.Array(Schema.String),
        Result: Schema.Struct({ sessionId: Schema.String }),
        execute: (ids) => sql`
            select d.session_id as "sessionId" from replay_erasures d
            where d.project_id = ${projectId} and d.session_id in ${sql.in(ids)}
          `,
      })(sessions),
      (rows) => rows.map(({ sessionId }) => sessionId),
    ),
});

const columns = (sql: Sql) => sql`
  id::float8 as id, uuid::text as uuid, token,
  name,
  anonymize_ips as "anonymizeIps",
  replay_retention_days as "replayRetentionDays", settings,
  exists (select 1 from project_arrivals a
    where a.project_id = projects.id)
    as "ingestedEvent",
  created_at as "createdAt", updated_at as "updatedAt",
  deleting_at as "deletingAt"
`;

const tagArray = (sql: Sql, tags: readonly string[]) =>
  sql`array(select jsonb_array_elements_text(${JSON.stringify(tags)}::jsonb))`;

const filtered = (sql: Sql, filter: ProjectFilter) => sql`
  deleting_at is null
  and (${filter.search === ""}
    or strpos(name_key, ${withoutCase(filter.search)}) > 0)
  and (${filter.tags.length === 0} or (case when ${filter.anyTag}
    then settings -> 'tags' ?| ${tagArray(sql, filter.tags)}
    else settings -> 'tags' ?& ${tagArray(sql, filter.tags)} end))
`;

const listings = (sql: Sql) => {
  const live = SqlSchema.findOneOption({
    Request: Schema.Finite,
    Result: LiveProject,
    execute: (id) => sql`
      select id::float8 as id, settings ->> 'timezone' as timezone from projects
      where id = ${id} and deleting_at is null
    `,
  });
  const firstLive = SqlSchema.findOneOption({
    Request: Schema.Array(Schema.Finite),
    Result: LiveProject,
    execute: (among) => sql`
      select id::float8 as id, settings ->> 'timezone' as timezone from projects
      where deleting_at is null
        and (${among.length === 0} or id = any(${bigints(among)}::bigint[]))
      order by id
      limit 1
    `,
  });
  const notLive = SqlSchema.findAll({
    Request: Schema.Array(Schema.Finite),
    Result: Id,
    execute: (ids) => sql`
      select wanted.id::float8 as id
      from unnest(${bigints(ids)}::bigint[]) as wanted(id)
      left join projects on projects.id = wanted.id
        and projects.deleting_at is null
      where projects.id is null
    `,
  });
  const firstCreatedAt = SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ at: Schema.NullOr(Timestamp) }),
    execute: () => sql`select min(created_at) as at from projects`,
  });
  return {
    get: SqlSchema.findOneOption({
      Request: Schema.Finite,
      Result: ProjectRecord,
      execute: (id) =>
        sql`select ${columns(sql)} from projects where id = ${id}`,
    }),
    live,
    firstLive,
    notLive: (ids: readonly number[]) =>
      Effect.map(notLive(ids), (rows) => rows.map((row) => row.id)),
    page: (page: ProjectPage) =>
      SqlSchema.findAll({
        Request: Schema.Void,
        Result: ProjectRecord,
        execute: () => sql`
          select ${columns(sql)} from projects where ${filtered(sql, page)}
          order by id limit ${page.limit} offset ${page.offset}
        `,
      })(),
    count: (filter: ProjectFilter) =>
      Effect.map(
        SqlSchema.findOne({
          Request: Schema.Void,
          Result: Schema.Struct({ count: Schema.Finite }),
          execute: () => sql`
            select count(*)::int as count from projects
            where ${filtered(sql, filter)}
          `,
        })(),
        ({ count }) => count,
      ),
    firstCreatedAt: Effect.map(
      Effect.suspend(() => firstCreatedAt()),
      ({ at }) => at,
    ),
    nameTaken: (name: string, except: number | null) =>
      Effect.map(
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: Id,
          execute: () => sql`
            select id::float8 as id from projects
            where name_key = ${nameKey(name)}
              and (${except}::bigint is null or id <> ${except})
            limit 1
          `,
        })(),
        (rows) => rows.length > 0,
      ),
    tokenTaken: (token: string, except: number | null) =>
      Effect.map(
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: Id,
          execute: () => sql`
            select id::float8 as id from projects where token = ${token}
            union all
            select released_by::float8 as id from retired_tokens
            where token_digest = encode(sha256(convert_to(${token}, 'UTF8')), 'hex')
              and (${except}::bigint is null or released_by <> ${except})
            limit 1
          `,
        })(),
        (rows) => rows.length > 0,
      ),
  };
};

const lockNames = (sql: Sql) =>
  sql`select pg_advisory_xact_lock(hashtext('openhawk:project-create'))`;

const orNameTaken = <Value, Failure, Requires>(
  write: Effect.Effect<Value, Failure, Requires>,
) =>
  Effect.catchIf(
    write,
    (error) => isTakenIn(error, "name_key"),
    () => Effect.fail(new NameTaken()),
  );

const create = (sql: Sql) => {
  const everAny = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Id,
    execute: () => sql`
      select id::float8 as id from projects
      union all
      select released_by::float8 as id from retired_tokens
      limit 1
    `,
  });
  const defaultNames = SqlSchema.findAll({
    Request: Schema.Void,
    Result: NameKey,
    execute: () => sql`
      select name_key as "nameKey" from projects
      where starts_with(name_key, ${DEFAULT_NAME_KEY})
    `,
  });
  const insert = (project: NewProject, name: string, second: number) =>
    SqlSchema.findOne({
      Request: Schema.Void,
      Result: ProjectRecord,
      execute: () => sql`
        insert into projects
          (id, token, name, name_key, anonymize_ips, replay_retention_days,
            settings)
        overriding system value
        values (
          setval(pg_get_serial_sequence('projects', 'id'),
            greatest(${second}::bigint,
              nextval(pg_get_serial_sequence('projects', 'id')))),
          ${project.token}, ${name}, ${nameKey(name)}, ${project.anonymizeIps},
          ${project.retentionDays},
          ${JSON.stringify(project.settings)}::jsonb)
        returning ${columns(sql)}
      `,
    })();
  const add = (project: NewProject) =>
    Effect.gen(function* () {
      const name =
        project.name ??
        nextDefaultName((yield* defaultNames()).map((row) => row.nameKey));
      const row = yield* insert(project, name, yield* currentSecond);
      yield* provisionDashboard(sql)(row.id, project.starters, project.author);
      return row;
    });
  return {
    create: (project: NewProject) =>
      orNameTaken(
        sql.withTransaction(Effect.andThen(lockNames(sql), add(project))),
      ),
    createFirst: (project: NewProject) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* lockNames(sql);
          if (Option.isNone(yield* everAny())) {
            yield* add(project);
          }
        }),
      ),
  };
};

const write = (sql: Sql) => (id: number, changes: ProjectChanges) =>
  SqlSchema.findOne({
    Request: Schema.Void,
    Result: ProjectRecord,
    execute: () => sql`
      update projects set token = coalesce(${changes.token}, token),
        name = coalesce(${changes.name}, name),
        name_key = coalesce(
          ${changes.name === null ? null : nameKey(changes.name)}, name_key),
        anonymize_ips = coalesce(${changes.anonymizeIps}, anonymize_ips),
        replay_retention_days = coalesce(
          ${changes.retentionDays}::int, replay_retention_days),
        settings = settings || ${JSON.stringify(changes.replaced)}::jsonb || coalesce((
          select jsonb_object_agg(merged.key, case
            when jsonb_typeof(projects.settings -> merged.key) = 'object'
            then projects.settings -> merged.key else '{}'::jsonb
          end || merged.value)
          from jsonb_each(${JSON.stringify(changes.merged)}::jsonb) as merged
        ), '{}'::jsonb),
        updated_at = case when ${changes.touchesTeam}
          then now() else updated_at end
      where id = ${id}
      returning ${columns(sql)}
    `,
  })().pipe(
    orNameTaken,
    Effect.catchIf(
      (error) => changes.token !== null && isUniqueViolation(error),
      () => Effect.fail(new TokenTaken()),
    ),
  );

const combinedSettings = (sql: Sql, id: number, changes: ProjectChanges) =>
  Effect.map(
    SqlSchema.findOne({
      Request: Schema.Void,
      Result: Schema.Struct({ settings: ProjectRecord.fields.settings }),
      execute: () =>
        sql`select settings from projects where id = ${id} for update`,
    })(),
    ({ settings }) =>
      Object.fromEntries(
        Object.entries(changes.combined).map(([name, combine]) => [
          name,
          combine(settings[name]),
        ]),
      ),
  );

const save = (sql: Sql, id: number, changes: ProjectChanges) =>
  Object.keys(changes.combined).length === 0
    ? write(sql)(id, changes)
    : sql.withTransaction(
        Effect.flatMap(combinedSettings(sql, id, changes), (combined) =>
          write(sql)(id, {
            ...changes,
            replaced: { ...changes.replaced, ...combined },
          }),
        ),
      );

const update = (sql: Sql) => (id: number, changes: ProjectChanges) =>
  changes.name === null
    ? save(sql, id, changes)
    : sql.withTransaction(
        Effect.andThen(lockNames(sql), save(sql, id, changes)),
      );

export const ProjectsPg = Layer.effect(
  Projects,
  Effect.map(Sql, (sql) =>
    Projects.of({
      ...captureReads(sql),
      ...listings(sql),
      ...create(sql),
      update: update(sql),
      markDeleting: SqlSchema.findOneOption({
        Request: Schema.Finite,
        Result: ProjectRecord,
        execute: (id) => sql`
          with marked as (
            update projects set deleting_at = now()
            where id = ${id} and deleting_at is null
            returning ${columns(sql)}
          ), fenced as (
            insert into basin_retention (project_id, deleted_at)
            select id, "deletingAt" from marked
            on conflict (project_id) do update set
              deleted_at = excluded.deleted_at
          )
          select * from marked
        `,
      }),
    }),
  ),
);
