import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { Array, Effect, Option, Schema } from "effect";

import { untilSettled } from "../db/d1.ts";
import type { D1 } from "../db/d1.ts";
import { isTakenIn, isUniqueViolation } from "../db/failure.ts";
import { projects, retiredTokens } from "../db/tables/sqlite/core.ts";
import { now } from "../db/tables/sqlite/time.ts";
import { record } from "./layer-d1-record.ts";
import {
  currentSecond,
  nameKey,
  NameTaken,
  nextDefaultName,
  ProjectRecord,
  settingsAfter,
  TokenTaken,
} from "./projects.ts";
import type { NewProject, ProjectChanges } from "./projects.ts";

type Database = D1["Service"] & {
  readonly digestOf: (token: string) => Effect.Effect<string>;
  readonly uuid: Effect.Effect<string>;
};

const Id = Schema.Struct({ id: Schema.Finite });
const NameKey = Schema.Struct({ nameKey: Schema.String });

export const tokenTaken =
  ({ db, digestOf, rows }: Database) =>
  (token: string, except: number | null) =>
    Effect.gen(function* () {
      const digest = yield* digestOf(token);
      const holders = yield* rows(
        Id,
        db
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.token, token)),
      );
      const releasers = yield* rows(
        Id,
        db
          .select({ id: retiredTokens.releasedBy })
          .from(retiredTokens)
          .where(
            and(
              eq(retiredTokens.tokenDigest, digest),
              except === null
                ? undefined
                : ne(retiredTokens.releasedBy, except),
            ),
          ),
      );
      return holders.length + releasers.length > 0;
    });

const insertStatements = (
  project: NewProject,
  name: string,
  digest: string,
  uuid: string,
  { second, onlyFirst }: { second: number; onlyFirst: boolean },
) => {
  const added = sql`(select id from projects where uuid = ${uuid})`;
  const starters = JSON.stringify(project.starters);
  return [
    sql`
      insert into projects (id, uuid, token, token_digest, name, name_key,
        anonymize_ips, replay_retention_days, settings)
      select max(${second}, 1 + coalesce(
          (select seq from sqlite_sequence where name = 'projects'), 0)),
        ${uuid}, ${project.token}, ${digest}, ${name}, ${nameKey(name)},
        ${project.anonymizeIps ? 1 : 0}, ${project.retentionDays},
        ${JSON.stringify(project.settings)}
      where ${onlyFirst ? 0 : 1}
        or not exists (select 1 from projects)
          and not exists (select 1 from retired_tokens)
      returning id
    `,
    sql`
      insert into dashboards (project_id, name, creation_mode)
      select id, 'Dashboard', 'template' from ${added}
    `,
    sql`
      insert into insights (project_id, short_id, name, query, created_by_id,
        created_by_email, last_modified_by_id, last_modified_by_email)
      select added.id, starter.value ->> 'shortId', starter.value ->> 'name',
        starter.value ->> 'query', ${project.author.authorId},
        ${project.author.authorEmail}, ${project.author.authorId},
        ${project.author.authorEmail}
      from ${added} added cross join json_each(${starters}) starter
      order by starter.key
    `,
    sql`
      insert into dashboard_tiles (project_id, dashboard_id, insight_id,
        layouts)
      select added.id, dashboards.id, insights.id, starter.value ->> 'layouts'
      from ${added} added
      cross join json_each(${starters}) starter
      join dashboards on dashboards.project_id = added.id
      join insights on insights.project_id = added.id
        and insights.short_id = starter.value ->> 'shortId'
      order by starter.key
    `,
  ];
};

export const create =
  ({ batch, db, digestOf, rows, uuid }: Database) =>
  (project: NewProject) =>
    Effect.gen(function* () {
      const digest = yield* digestOf(project.token);
      const attempt = Effect.gen(function* () {
        const name =
          project.name ??
          nextDefaultName(
            (yield* rows(
              NameKey,
              db
                .select({ nameKey: projects.nameKey })
                .from(projects)
                .where(isNotNull(projects.nameKey)),
            )).map((taken) => taken.nameKey),
          );
        const [inserted] = yield* batch(
          insertStatements(project, name, digest, yield* uuid, {
            second: yield* currentSecond,
            onlyFirst: false,
          }),
        );
        const [added] = yield* Schema.decodeUnknownEffect(Schema.Array(Id))(
          inserted,
        );
        if (added !== undefined) {
          const [row] = yield* rows(
            ProjectRecord,
            db.select(record).from(projects).where(eq(projects.id, added.id)),
          );
          return Option.some(yield* Effect.fromNullishOr(row));
        }
        return Option.none();
      }).pipe(
        Effect.catchIf(
          (error) => isTakenIn(error, "name_key"),
          () =>
            project.name === null
              ? Effect.succeedNone
              : Effect.fail(new NameTaken()),
        ),
      );
      return yield* untilSettled(attempt);
    });

export const createFirst =
  ({ batch, digestOf, uuid }: Database) =>
  (project: NewProject) =>
    Effect.gen(function* () {
      const digest = yield* digestOf(project.token);
      const name = project.name ?? nextDefaultName([]);
      yield* batch(
        insertStatements(project, name, digest, yield* uuid, {
          second: yield* currentSecond,
          onlyFirst: true,
        }),
      );
    });

export const update =
  ({ db, digestOf, rows }: Database) =>
  (id: number, changes: ProjectChanges) =>
    Effect.gen(function* () {
      const { anonymizeIps, name, retentionDays, token } = changes;
      const claim =
        token === null ? {} : { token, tokenDigest: yield* digestOf(token) };
      const columns = {
        ...claim,
        ...(name === null ? {} : { name, nameKey: nameKey(name) }),
        ...(anonymizeIps === null ? {} : { anonymizeIps }),
        ...(retentionDays === null
          ? {}
          : { replayRetentionDays: retentionDays }),
        ...(changes.touchesTeam ? { updatedAt: now } : {}),
      };
      const attempt = Effect.gen(function* () {
        const [current] = yield* rows(
          Schema.Struct({
            settings: ProjectRecord.fields.settings,
            stored: Schema.String,
          }),
          db
            .select({
              settings: projects.settings,
              stored: sql`${projects.settings}`.mapWith(String).as("stored"),
            })
            .from(projects)
            .where(eq(projects.id, id)),
        );
        const { settings, stored } = yield* Effect.fromNullishOr(current);
        const updated = yield* rows(
          ProjectRecord,
          db
            .update(projects)
            .set({ ...columns, settings: settingsAfter(settings, changes) })
            .where(
              and(eq(projects.id, id), sql`${projects.settings} = ${stored}`),
            )
            .returning(record),
        );
        return Array.head(updated);
      });
      return yield* untilSettled(attempt);
    }).pipe(
      Effect.catchIf(
        (error) => isTakenIn(error, "name_key"),
        () => Effect.fail(new NameTaken()),
      ),
      Effect.catchIf(
        (error) => changes.token !== null && isUniqueViolation(error),
        () => Effect.fail(new TokenTaken()),
      ),
    );
