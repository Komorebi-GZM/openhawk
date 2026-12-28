import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { publishIdentity } from "../scheduled.ts";
import { adminLayer } from "../testing/admin-database.ts";
import {
  inArchive,
  reset,
  seedMerged,
  withCatalog,
  withLake,
} from "../testing/identity-build-db.ts";
import { capturedLogs } from "../testing/logs.ts";
import { query } from "../testing/persons-fixture.ts";
import { IdentityBuildFailed } from "./identity-build-rows.ts";
import type { BuildWriter } from "./identity-build.ts";

const FOLD = 1;
const GONE = "metadata/00013.metadata.json: 404 Not Found";

const unreadable = Effect.fail(
  new IdentityBuildFailed({ cause: new Error(GONE) }),
);

const run = (identityBuilds: Effect.Effect<BuildWriter, IdentityBuildFailed>) =>
  Effect.gen(function* () {
    const { lines, capture } = capturedLogs();
    const exit = yield* capture(
      Effect.exit(
        inArchive(
          withLake((seqs) =>
            publishIdentity({ seqs, identityBuilds }, new Date(0)),
          ),
        ),
      ),
    );
    return { exit, reasons: lines.filter((line) => line.includes(GONE)) };
  });

const expireLeases = query(
  "update basin_identity_candidates set worker_until = now() - interval '1 second', lease_until = null",
);

const holdLease = query(
  "update basin_identity_candidates set worker = 'stopped', worker_until = now() + interval '10 minutes'",
);

const recorded = query<{ failures: number; error: string }>(
  `select failures, error from basin_fold_status where id = 2`,
);

const tracked = query<{ project: string | null; failures: number }>(
  "select cursor->>'projectId' as project, failures from basin_fold_status where id = 2",
);

const failingFor = (project: number, writer: BuildWriter) =>
  Effect.succeed({
    ...writer,
    append: (rows: Parameters<BuildWriter["append"]>[0]) =>
      rows[0]?.project_id === project ? unreadable : writer.append(rows),
  });

beforeEach(() =>
  Effect.andThen(reset, query("truncate basin_fold_status")).pipe(
    Effect.provide(adminLayer),
  ),
);

layer(adminLayer, { excludeTestServices: true })("identity failures", (it) => {
  it.effect(
    "says why identity work failed, raises an error on the third failure, and clears once it works",
    () =>
      withCatalog((_catalog, writer) =>
        Effect.gen(function* () {
          yield* seedMerged(10);
          const broken = Effect.succeed({
            ...writer,
            append: () => unreadable,
          });
          const first = yield* run(broken);
          expect(first.reasons).toHaveLength(2);
          expect(first.reasons[0]).toContain("Identity work deferred");
          expect((yield* run(broken)).reasons).toHaveLength(2);
          const third = yield* run(broken);
          expect(third.reasons).toHaveLength(3);
          expect(third.reasons[2]).toContain("Identity work keeps failing");
          expect(third.reasons[2]).toContain('"level":"ERROR"');
          expect(yield* recorded).toEqual([
            { failures: 3, error: `Error: ${GONE}` },
          ]);

          expect((yield* run(broken)).reasons).toHaveLength(3);

          yield* run(Effect.succeed(writer));
          expect(yield* recorded).toEqual([]);
        }),
      ),
  );

  it.effect("tracks one project, whatever happens to the others", () =>
    withCatalog((_catalog, writer) =>
      Effect.gen(function* () {
        yield* seedMerged(10);
        yield* run(failingFor(1, writer));
        yield* holdLease;
        yield* query(
          "insert into basin_erasure(project_id,distinct_id,cutoff_received_at) values(2,'other',now())",
        );
        yield* run(failingFor(2, writer));
        expect(yield* tracked).toEqual([{ project: "1", failures: 1 }]);

        yield* expireLeases;
        yield* run(failingFor(2, writer));
        expect(yield* tracked).toEqual([{ project: "2", failures: 1 }]);
      }),
    ),
  );

  it.effect("says what the database refused, without the lake token", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(
        Effect.fail(
          new IdentityBuildFailed({
            cause: new Error("Query failed", {
              cause: new Error(`${GONE} (authorization: Bearer s3cret-token)`),
            }),
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const [row] = yield* recorded;
      expect(row?.error).toContain("Query failed");
      expect(row?.error).toContain(GONE);
      expect(row?.error).not.toContain("s3cret-token");
    }),
  );

  it.effect(
    "keeps the record while a stopped worker's lease blocks a retry",
    () =>
      withCatalog((_catalog, writer) =>
        Effect.gen(function* () {
          yield* seedMerged(10);
          yield* run(Effect.succeed({ ...writer, append: () => unreadable }));
          yield* holdLease;
          yield* run(Effect.succeed(writer));
          expect(yield* recorded).toEqual([
            { failures: 1, error: `Error: ${GONE}` },
          ]);
        }),
      ),
  );

  it.effect("keeps counting when a project's failure stops the whole run", () =>
    withCatalog((_catalog, writer) =>
      Effect.gen(function* () {
        yield* seedMerged(10);
        yield* run(failingFor(1, writer));
        expect((yield* run(unreadable)).reasons).toHaveLength(1);
        const third = yield* run(unreadable);
        expect(third.reasons).toHaveLength(2);
        expect(third.reasons[1]).toContain("Identity work keeps failing");
        expect(yield* tracked).toEqual([{ project: null, failures: 3 }]);
      }),
    ),
  );

  it.effect("records a catalog that can't be opened and still fails", () =>
    Effect.gen(function* () {
      const { exit } = yield* run(unreadable);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* recorded).toEqual([
        { failures: 1, error: `Error: ${GONE}` },
      ]);
    }),
  );

  it.effect("leaves the fold's own failure record alone", () =>
    withCatalog((_catalog, writer) =>
      Effect.gen(function* () {
        yield* query(
          `insert into basin_fold_status values (${String(FOLD)}, 2, 'fold', null, now(), now())`,
        );
        yield* run(unreadable);
        yield* run(Effect.succeed(writer));
        expect(
          yield* query("select id, failures, error from basin_fold_status"),
        ).toEqual([{ id: FOLD, failures: 2, error: "fold" }]);
      }),
    ),
  );
});
