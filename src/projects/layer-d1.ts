import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Array, Effect, Layer, Option, Schema } from "effect";
import { Digest, SecureRandom } from "effect/crypto";

import { D1, valuesOf } from "../db/d1.ts";
import { projects } from "../db/tables/sqlite/core.ts";
import { now } from "../db/tables/sqlite/time.ts";
import { Timestamp } from "../server/api/row-schemas.ts";
import { tokenDigest } from "../server/ingest/project-tokens.ts";
import { WebCryptoLayer } from "../server/lib/crypto.ts";
import { captureReads } from "./layer-d1-capture.ts";
import { live, record } from "./layer-d1-record.ts";
import { create, createFirst, tokenTaken, update } from "./layer-d1-writes.ts";
import {
  LiveProject,
  nameKey,
  ProjectRecord,
  Projects,
  withoutCase,
} from "./projects.ts";
import type { ProjectFilter, ProjectPage } from "./projects.ts";

const Id = Schema.Struct({ id: Schema.Finite });
const Count = Schema.Struct({ count: Schema.Finite });

const tagged = ({ tags, anyTag }: ProjectFilter) => {
  if (tags.length === 0) {
    return sql`true`;
  }
  const own = sql`(select value from json_each(${projects.settings}, '$.tags')
    where value is not null)`;
  return anyTag
    ? sql`exists (select 1 from json_each(${JSON.stringify(tags)}) wanted
        where wanted.value in ${own})`
    : sql`not exists (select 1 from json_each(${JSON.stringify(tags)}) wanted
        where wanted.value not in ${own})`;
};

const filtered = (filter: ProjectFilter) =>
  and(
    live,
    filter.search === ""
      ? undefined
      : sql`instr(${projects.nameKey}, ${withoutCase(filter.search)}) > 0`,
    tagged(filter),
  );

const listings = ({ db, rows }: D1["Service"]) => {
  const recordWhere = (condition: SQL | undefined) =>
    rows(ProjectRecord, db.select(record).from(projects).where(condition));
  const liveIds = (condition?: SQL) =>
    Effect.map(
      rows(
        Id,
        db
          .select({ id: projects.id })
          .from(projects)
          .where(and(live, condition))
          .orderBy(asc(projects.id)),
      ),
      (found) => found.map(({ id }) => id),
    );
  const firstOf = (condition?: SQL) =>
    Effect.map(
      rows(
        LiveProject,
        db
          .select({
            id: projects.id,
            timezone: sql<string | null>`${projects.settings} ->> '$.timezone'`,
          })
          .from(projects)
          .where(and(live, condition))
          .orderBy(asc(projects.id))
          .limit(1),
      ),
      Array.head,
    );
  return {
    get: (id: number) =>
      Effect.map(recordWhere(eq(projects.id, id)), Array.head),
    live: (id: number) => firstOf(eq(projects.id, id)),
    firstLive: (among: readonly number[]) =>
      firstOf(
        among.length === 0 ? undefined : inArray(projects.id, valuesOf(among)),
      ),
    notLive: (ids: readonly number[]) =>
      Effect.map(liveIds(inArray(projects.id, valuesOf(ids))), (found) =>
        ids.filter((id) => !found.includes(id)),
      ),
    page: (page: ProjectPage) =>
      rows(
        ProjectRecord,
        db
          .select(record)
          .from(projects)
          .where(filtered(page))
          .orderBy(asc(projects.id))
          .limit(page.limit)
          .offset(page.offset),
      ),
    count: (filter: ProjectFilter) =>
      Effect.map(
        rows(
          Count,
          db.select({ count: count() }).from(projects).where(filtered(filter)),
        ),
        (found) => found[0]?.count ?? 0,
      ),
    firstCreatedAt: Effect.map(
      rows(
        Schema.Struct({ at: Timestamp }),
        db
          .select({ at: projects.createdAt })
          .from(projects)
          .orderBy(asc(projects.createdAt))
          .limit(1),
      ),
      (found) => found[0]?.at ?? null,
    ),
    nameTaken: (name: string, except: number | null) =>
      Effect.map(
        rows(
          Id,
          db
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.nameKey, nameKey(name)),
                except === null ? undefined : ne(projects.id, except),
              ),
            ),
        ),
        (found) => found.length > 0,
      ),
  };
};
export const ProjectsD1 = Layer.effect(
  Projects,
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const database = {
      ...(yield* D1),
      uuid: Effect.orDie(random.uuidV4()),
      digestOf: (token: string) =>
        tokenDigest(token).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.orDie,
        ),
    };
    return Projects.of({
      ...captureReads(database),
      ...listings(database),
      tokenTaken: tokenTaken(database),
      create: create(database),
      createFirst: createFirst(database),
      update: update(database),
      markDeleting: (id) =>
        Effect.gen(function* () {
          const [marked = []] = yield* database.batch([
            database.db
              .update(projects)
              .set({ deletingAt: now })
              .where(and(eq(projects.id, id), live))
              .returning({ id: projects.id }),
            sql`insert into basin_retention (project_id, deleted_at)
              select id, deleting_at from projects
              where id = ${id} and deleting_at is not null
              on conflict (project_id) do update set
                deleted_at = excluded.deleted_at`,
          ]);
          if (marked.length === 0) {
            return Option.none();
          }
          const found = yield* database.rows(
            ProjectRecord,
            database.db
              .select(record)
              .from(projects)
              .where(eq(projects.id, id)),
          );
          return Array.head(found);
        }),
    });
  }),
).pipe(Layer.provide(WebCryptoLayer));
