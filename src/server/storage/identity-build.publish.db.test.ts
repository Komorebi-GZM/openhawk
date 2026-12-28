import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import {
  OLD,
  buildMatchesPg,
  fence,
  inArchive,
  withLake,
  matchesOracle,
  publish,
  publishOnce,
  publishedState,
  record,
  reset,
  seedMerged,
  status,
  visible,
  withCatalog,
} from "../testing/identity-build-db.ts";
import { visibleBuildRows } from "../testing/identity-build.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { identityState } from "./identity-log.ts";
import {
  publishIdentityBuild,
  publishIdentityBuilds,
} from "./identity-publisher.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })("identity build", (it) => {
  it.effect(
    "resumes a paged base without exposing partial rows and catches changes during the scan",
    () =>
      withCatalog((_catalog, writer) =>
        Effect.gen(function* () {
          yield* seedMerged(15_000);
          expect((yield* publishOnce(writer)).kind).toBe("pending");
          const checkpoint = yield* query<{
            build_id: string;
            resume_after: string;
          }>(
            "select build_id, resume_after from basin_identity_candidates where project_id=1",
          );
          expect(checkpoint).toHaveLength(1);
          expect((yield* publishedState).build).toBeUndefined();
          yield* fence("a1");
          expect((yield* publishOnce(writer)).kind).toBe("pending");
          const next = yield* query<{ build_id: string; resume_after: string }>(
            "select build_id, resume_after from basin_identity_candidates where project_id=1",
          );
          expect(next[0]?.build_id).toBe(checkpoint[0]?.build_id);
          expect(next[0]?.resume_after).not.toBe(checkpoint[0]?.resume_after);
          expect((yield* publishOnce(writer)).kind).toBe("published");
          expect((yield* publishedState).build?.id).toBe(
            checkpoint[0]?.build_id,
          );
          yield* buildMatchesPg;
        }),
      ),
  );

  it.effect("continues publishing other projects when one writer fails", () =>
    withCatalog((_catalog, writer) =>
      Effect.gen(function* () {
        yield* seedMerged(10);
        yield* query(
          "insert into basin_erasure(project_id,distinct_id,cutoff_received_at) values(2,'other',now())",
        );
        const results = yield* inArchive(
          withLake((lake) =>
            publishIdentityBuilds(
              {
                ...writer,
                append: (rows) =>
                  rows[0]?.project_id === 2
                    ? Effect.die("writer offline")
                    : writer.append(rows),
              },
              lake,
            ),
          ),
        );
        expect(results.map((item) => item.kind).toSorted()).toEqual([
          "deferred",
          "published",
        ]);
        yield* buildMatchesPg;
      }),
    ),
  );

  it.effect(
    "survives a publisher crash after the Iceberg commit and before the CAS",
    () =>
      withCatalog((catalog, writer) =>
        Effect.gen(function* test() {
          yield* seedMerged(300);
          sentRows.push(
            record(1, "a1", OLD),
            record(2, "u1", OLD),
            record(3, "a2", OLD),
          );
          yield* publish(writer);
          const pinned = (yield* identityState(1))?.build;
          for (const batch of [true, false]) {
            yield* fence(batch ? "a1" : "a2");
            const commits = catalog.state.commits;
            const crashed = yield* Effect.result(
              publishOnce(
                writer,
                { ...(batch ? {} : { batchLimit: 0 }), workerMs: 0 },
                { afterWrite: Effect.die("crash after commit") },
              ),
            ).pipe(
              Effect.catchDefect(() => Effect.succeed("crashed" as const)),
            );
            expect(crashed).toBe("crashed");
            expect(catalog.state.commits).toBeGreaterThan(commits);
            expect((yield* identityState(1))?.build).toEqual(pinned);
            expect(yield* visible).not.toContain(
              record(batch ? 1 : 3, "x", OLD).uuid,
            );
            yield* matchesOracle;
          }
          expect((yield* publish(writer))[0]).toBe("published");
          const next = (yield* identityState(1))?.build;
          expect(next?.id).not.toBe(pinned?.id);
          expect(next?.batch).toBe(0);
          yield* buildMatchesPg;
          yield* matchesOracle;
        }),
      ),
    120_000,
  );

  it.effect(
    "answers 503 when the pinned build is missing or partial, never an unfenced join",
    () =>
      withCatalog((_catalog, writer) =>
        Effect.gen(function* test() {
          yield* seedMerged(300, 3);
          sentRows.push(record(1, "a3", OLD), record(2, "u3", OLD));
          yield* publish(writer);
          expect(yield* visible).toEqual([record(2, "u3", OLD).uuid]);
          const saved = visibleBuildRows.splice(0);
          expect(yield* status("SELECT count(*) AS n FROM events")).toBe(503);
          visibleBuildRows.push(
            ...saved.filter((row) => row.distinct_id !== "a3"),
          );
          expect(yield* status("SELECT count(*) AS n FROM events")).toBe(503);
          visibleBuildRows.length = 0;
          visibleBuildRows.push(...saved, ...saved.slice(0, 1));
          expect(yield* status("SELECT count(*) AS n FROM events")).toBe(503);
          visibleBuildRows.length = 0;
          visibleBuildRows.push(...saved);
          expect(yield* visible).toEqual([record(2, "u3", OLD).uuid]);
        }),
      ),
    120_000,
  );

  it.effect(
    "keeps the pin and serves the delta while Basin has not shown a commit",
    () =>
      withCatalog((catalog, writer) =>
        Effect.gen(function* test() {
          yield* seedMerged(300);
          sentRows.push(
            record(1, "a1", OLD),
            record(2, "u1", OLD),
            record(3, "x1", OLD),
          );
          yield* publish(writer);
          const pinned = yield* identityState(1);
          catalog.state.hold = true;
          yield* fence("a1");
          yield* query(
            "insert into person_distinct_ids (project_id, distinct_id, person_id) values (1, 'x1', md5('p1')::uuid)",
          );
          expect(yield* publish(writer)).toEqual(["pending"]);
          expect((yield* identityState(1))?.build).toEqual(pinned?.build);
          expect(yield* visible).toEqual([
            record(2, "u1", OLD).uuid,
            record(3, "x1", OLD).uuid,
          ]);
          yield* matchesOracle;
          expect(yield* publish(writer)).toEqual(["pending"]);
          catalog.state.hold = false;
          catalog.release();
          expect((yield* publish(writer))[0]).toBe("published");
          yield* buildMatchesPg;
          yield* matchesOracle;
        }),
      ),
    120_000,
  );

  it.effect(
    "lets only one of two racing publishers move the pointer",
    () =>
      withCatalog((_catalog, writer) =>
        Effect.gen(function* test() {
          yield* seedMerged(300);
          sentRows.push(record(1, "a1", OLD), record(2, "u1", OLD));
          yield* publish(writer);
          yield* fence("a1");
          const sql = yield* PgClient.PgClient;
          let inner = "";
          const outer = yield* publishOnce(
            writer,
            { batchLimit: 0 },
            {
              afterWrite: Effect.gen(function* rival() {
                const result = yield* withIssueArchive(
                  withLake((lake) =>
                    publishIdentityBuild(1, writer, lake, { batchLimit: 0 }),
                  ).pipe(
                    Effect.provideService(PgClient.PgClient, sql),
                    Effect.orDie,
                  ),
                );
                inner = result.kind;
              }),
            },
          );
          expect(inner).toBe("raced");
          expect(outer.kind).toBe("published");
          yield* buildMatchesPg;
          yield* matchesOracle;
        }),
      ),
    120_000,
  );

  it.effect("drops a publication for a project being deleted", () =>
    withCatalog((_catalog, writer) =>
      Effect.gen(function* test() {
        yield* seedMerged(300);
        yield* fence("a1");
        const result = yield* publishOnce(
          writer,
          {},
          {
            afterWrite: query(
              "update projects set deleting_at = now() where id = 1",
            ).pipe(Effect.asVoid),
          },
        );
        expect(result.kind).toBe("raced");
        expect((yield* identityState(1))?.build).toBeUndefined();
      }),
    ),
  );
});
