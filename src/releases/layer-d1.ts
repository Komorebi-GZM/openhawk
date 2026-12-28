import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Array, Effect, Layer, Schema } from "effect";

import { D1, valuesOf } from "../db/d1.ts";
import { errorTrackingReleases as releases } from "../db/tables/sqlite/core.ts";
import { ReleaseRecord, Releases } from "./releases.ts";
import type { ReleaseFilter } from "./releases.ts";

const record = {
  id: releases.id,
  projectId: releases.projectId,
  hashId: releases.hashId,
  version: releases.version,
  project: releases.project,
  metadata: releases.metadata,
  createdAt: releases.createdAt,
};

const filtered = ({ projectId, version, project }: ReleaseFilter) =>
  and(
    eq(releases.projectId, projectId),
    version === undefined ? undefined : eq(releases.version, version),
    project === undefined ? undefined : eq(releases.project, project),
  );

export const ReleasesD1 = Layer.effect(
  Releases,
  Effect.map(D1, ({ db, rows }) => {
    const one = (projectId: number, condition: SQL) =>
      Effect.map(
        rows(
          ReleaseRecord,
          db
            .select(record)
            .from(releases)
            .where(and(eq(releases.projectId, projectId), condition)),
        ),
        Array.head,
      );
    return Releases.of({
      byHash: (projectId, hashId) =>
        one(projectId, eq(releases.hashId, hashId)),
      get: (projectId, id) => one(projectId, eq(releases.id, id.toLowerCase())),
      page: (page) =>
        rows(
          ReleaseRecord,
          db
            .select(record)
            .from(releases)
            .where(filtered(page))
            .orderBy(desc(releases.createdAt), desc(sql`rowid`))
            .limit(page.limit)
            .offset(page.offset),
        ),
      count: (filter) =>
        Effect.flatMap(
          rows(
            Schema.Struct({ total: Schema.Finite }),
            db
              .select({ total: count() })
              .from(releases)
              .where(filtered(filter)),
          ),
          (found) =>
            Effect.map(
              Effect.fromOption(Array.head(found)),
              ({ total }) => total,
            ),
        ),
      known: (projectId, ids) =>
        Effect.map(
          rows(
            Schema.Struct({ id: Schema.String }),
            db
              .select({ id: releases.id })
              .from(releases)
              .where(
                and(
                  eq(releases.projectId, projectId),
                  inArray(releases.id, valuesOf(ids)),
                ),
              ),
          ),
          (found) => found.map(({ id }) => id),
        ),
      create: (release) =>
        Effect.map(
          rows(
            ReleaseRecord,
            db
              .insert(releases)
              .values(release)
              .onConflictDoNothing({
                target: [releases.projectId, releases.hashId],
              })
              .returning(record),
          ),
          Array.head,
        ),
    });
  }),
);
