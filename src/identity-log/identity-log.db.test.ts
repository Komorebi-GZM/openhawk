import { expect } from "@effect/vitest";
import { Deferred, Effect, Exit, Schema } from "effect";

import type { Fold } from "../fold/fold.ts";
import { Persons } from "../persons/persons.ts";
import { deletePersons } from "../server/api/person-deletion.ts";
import type { BuildWriter } from "../server/storage/identity-build.ts";
import { collectIdentityBuilds } from "../server/storage/identity-publisher.ts";
import {
  bucketReplayStore,
  ReplayStore,
} from "../server/storage/replay-store.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { event } from "../server/testing/fold-pages.ts";
import {
  BUILD_STEPS,
  CANDIDATE_STEPS,
  IMPATIENT,
  VISITS,
  capture,
  compact,
  compactBuild,
  cutBuilds,
  cutCandidates,
  eraseEvents,
  publish,
  publishBuild,
  published,
  recover,
  startWithMergedPeople,
  visits,
  withWriter,
} from "../server/testing/identity-lake.ts";
import { memoryBucket } from "../server/testing/memory-bucket.ts";
import { IdentityBuilds } from "./identity-builds.ts";
import { IdentityCandidates } from "./identity-candidates.ts";
import { IdentityLog } from "./identity-log.ts";

const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

type Result = Effect.Success<
  ReturnType<typeof compactBuild> | ReturnType<typeof publishBuild>
>;

const winnersOf = (results: readonly Result[]) =>
  results.flatMap((result, racer) =>
    "build" in result
      ? [
          {
            racer,
            path: result.build.base === undefined ? "publish" : "compaction",
            build: `${result.build.id}/${result.build.batch}`,
          },
        ]
      : [],
  );

const build = Effect.flatMap(IdentityLog, (log) =>
  Effect.map(log.state(1), (state) => state?.build?.id),
);

const inState = (state: string) =>
  Effect.map(
    portableSql(
      `select build_id as id from basin_identity_builds where state = '${state}'`,
    ),
    (rows) => rows.map((row) => decodeId(row).id),
  );

onEachDatabase("IdentityLog", (it) => {
  it.effect("reads merged people without reading everyone", () =>
    Effect.gen(function* () {
      yield* startWithMergedPeople;
      expect(
        yield* Effect.updateService(visits, Persons, (persons) => ({
          ...persons,
          keyEntries: () => Effect.die("read every person"),
        })),
      ).toEqual(VISITS);
    }),
  );

  it.effect(
    "serves merged people and new deletions before and after publishing them",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          yield* eraseEvents("a1");
          yield* capture([
            event(2001, "$identify", "u2", { $anon_distinct_id: "late" }),
            event(2002, "visit", "late"),
          ]);
          const expected = ["a2=d:u2", "alone=d:alone", "late=d:u2"];
          expect(yield* visits).toEqual(expected);
          expect(yield* publish(writer)).toBe("published");
          expect(yield* publish(writer)).toBe("current");
          expect(yield* visits).toEqual(expected);
          const first = yield* build;
          expect(yield* compact(writer)).toBe("promoted");
          const second = yield* build;
          expect(second).not.toBe(first);
          expect(yield* inState("retired")).toEqual([first]);
          expect(yield* inState("active")).toEqual([second]);
          expect(yield* visits).toEqual(expected);
        }),
      ),
    60_000,
  );

  it.effect(
    "answers the same through a publish that dies at any step, then recovers",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          let index = 10;
          for (const step of BUILD_STEPS) {
            for (const cut of ["before", "after"] as const) {
              index += 1;
              yield* eraseEvents(`a${index}`);
              const died = yield* Effect.exit(
                publish(writer).pipe(cutBuilds(step, cut)),
              );
              expect(Exit.isFailure(died), `${step} ${cut}`).toBe(true);
              expect(yield* visits, `${step} ${cut}`).toEqual(VISITS);
              yield* recover(writer);
              expect(yield* visits, `${step} ${cut}`).toEqual(VISITS);
            }
          }
        }),
      ),
    120_000,
  );

  it.effect(
    "answers the same through a compaction that dies at any step, then recovers",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          const context = yield* Effect.context<Fold>();
          let index = 30;
          for (const step of CANDIDATE_STEPS) {
            for (const cut of ["before", "after"] as const) {
              index += 1;
              yield* eraseEvents(`a${index}`);
              yield* publish(writer);
              const late = eraseEvents(`u${index}`).pipe(
                Effect.provideContext(context),
                Effect.orDie,
                Effect.asVoid,
              );
              const duringBase: BuildWriter = {
                ...writer,
                append: (added) =>
                  Effect.andThen(
                    writer.append(added),
                    added.some((row) => row.batch === 0) ? late : Effect.void,
                  ),
              };
              const died = yield* Effect.exit(
                compact(duringBase, { workerMs: 0 }).pipe(
                  cutCandidates(step, cut),
                ),
              );
              expect(Exit.isFailure(died), `${step} ${cut}`).toBe(true);
              expect(yield* visits, `${step} ${cut}`).toEqual(VISITS);
              yield* recover(writer);
              expect(yield* visits, `${step} ${cut}`).toEqual(VISITS);
              expect(yield* inState("active")).toHaveLength(1);
            }
          }
        }),
      ),
    240_000,
  );

  it.effect(
    "lets one of several racing publishers and compactions through at a time",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          for (let round = 0; round < 5; round += 1) {
            yield* eraseEvents(`a${50 + round}`);
            const publishing = publishBuild(writer);
            const compacting = compactBuild(writer);
            const results = yield* Effect.all(
              [publishing, publishing, publishing, compacting, compacting],
              { concurrency: "unbounded" },
            );
            const winners = winnersOf(results);
            const seen = `round ${round}: ${JSON.stringify(winners)}`;
            const wins = (path: string) =>
              winners.filter((winner) => winner.path === path).length;
            expect(wins("publish"), seen).toBeLessThanOrEqual(1);
            expect(wins("compaction"), seen).toBeLessThanOrEqual(1);
            expect(
              new Set(winners.map((winner) => winner.build)).size,
              seen,
            ).toBe(winners.length);
            expect(yield* Effect.exit(visits), seen).toEqual(
              Exit.succeed(VISITS),
            );
            yield* recover(writer);
            expect(yield* visits).toEqual(VISITS);
          }
        }),
      ),
    120_000,
  );

  it.effect(
    "lets one of three publishers that read the same state through",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          yield* eraseEvents("a50");
          const all = yield* Deferred.make<boolean>();
          let read = 0;
          const allRead = Effect.suspend(() => {
            read += 1;
            return read < 3 ? Deferred.await(all) : Deferred.succeed(all, true);
          });
          const together = Effect.updateService(IdentityBuilds, (builds) => ({
            ...builds,
            pointer: (projectId: number) =>
              Effect.tap(builds.pointer(projectId), allRead),
          }));
          const results = yield* together(
            Effect.replicateEffect(publishBuild(writer), 3, {
              concurrency: "unbounded",
            }),
          );
          const seen = JSON.stringify(winnersOf(results));
          const kinds = results.map(({ kind }) => kind).toSorted();
          expect(kinds, seen).toEqual(["published", "raced", "raced"]);
          expect(yield* Effect.exit(visits), seen).toEqual(
            Exit.succeed(VISITS),
          );
        }),
      ),
    120_000,
  );

  it.effect(
    "keeps a displaced compaction out of its replacement's build",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          const candidates = yield* IdentityCandidates;
          const all =
            yield* Effect.context<
              Effect.Services<ReturnType<typeof compact>>
            >();
          const replacement = compact(writer, IMPATIENT).pipe(
            cutCandidates("recordBase", "before"),
            Effect.exit,
            Effect.provideContext(all),
          );
          let appended = 0;
          const displaced: BuildWriter = {
            ...writer,
            append: (rows) =>
              Effect.suspend(() => {
                appended += rows.length;
                return writer.append(rows);
              }),
          };
          const kind = yield* compact(displaced, IMPATIENT).pipe(
            Effect.provideService(IdentityCandidates, {
              ...candidates,
              start: (key, workerMs) =>
                Effect.tap(candidates.start(key, workerMs), () => replacement),
            }),
          );
          expect(kind).toBe("busy");
          expect(appended).toBe(0);
          yield* recover(writer);
          expect(yield* visits).toEqual(VISITS);
        }),
      ),
    120_000,
  );

  it.effect("falls back to deletions alone when too much has changed", () =>
    withWriter(() =>
      Effect.gen(function* () {
        yield* startWithMergedPeople;
        yield* eraseEvents("a1");
        const log = yield* IdentityLog;
        const all = yield* log.delta(1, 0, { keys: 1000, fences: 2 });
        expect(all).toMatchObject({ kind: "aliases" });
        const some = yield* log.delta(1, 0, { keys: 100, fences: 2 });
        const through: unknown = expect.stringMatching(
          /T\d\d:\d\d:\d\d\.\d{6}Z$/u,
        );
        const erased = (distinctId: string) => ({
          distinctId,
          key: null,
          generation: 1,
          retired: [{ through, key: "d:u1" }],
          cutoff: through,
        });
        expect(some).toMatchObject({ kind: "fences", pending: 301 });
        if (some.kind === "fences") {
          expect(
            some.erased.toSorted((left, right) =>
              left.distinctId.localeCompare(right.distinctId),
            ),
          ).toEqual([erased("a1"), erased("u1")]);
          expect(
            some.fences.map((fence) => fence.distinct_id).toSorted(),
          ).toEqual(["a1", "u1"]);
        }
        expect(yield* log.delta(1, 0, { keys: 100, fences: 1 })).toEqual({
          kind: "tooLarge",
        });
        const ids = Array.from(
          { length: 2500 },
          (_unused, index) => `a${2500 - index}`,
        );
        const aliases = yield* log.aliases(1, ids);
        expect(aliases.map((alias) => alias.distinctId)).toEqual(ids);
        expect(aliases.at(-2)).toEqual({
          distinctId: "a2",
          key: "d:u2",
          generation: 0,
          retired: null,
          cutoff: null,
        });
      }),
    ),
  );

  it.effect("keeps a replaced build until the last query on it ends", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        yield* published(writer);
        const log = yield* IdentityLog;
        const builds = yield* IdentityBuilds;
        const old = yield* build;
        const retired = builds.collectable({
          graceMs: 0,
          limit: 10,
          projectId: 1,
        });
        expect((yield* log.pin(1, "query", 60_000))?.build?.id).toBe(old);
        yield* log.pin(1, "dead", 0);
        yield* compact(writer);
        expect(yield* retired).toEqual([]);
        yield* log.release(1, "query");
        expect(yield* retired).toEqual([{ projectId: 1, buildId: old }]);
        yield* collectIdentityBuilds(writer, { graceMs: 0 });
        expect(yield* retired).toEqual([]);
        expect(yield* visits).toEqual(VISITS);
      }),
    ),
  );

  it.effect("publishes after a delete of IDs too long to have been sent", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        yield* published(writer);
        const summary = yield* deletePersons(
          1,
          {
            distinctIds: [
              "a2",
              ...Array.from({ length: 200 }, (_unused, index) =>
                String(index).padStart(60_000, "x"),
              ),
            ],
          },
          { deleteEvents: true, deleteRecordings: false, keepPerson: false },
        ).pipe(
          Effect.provideService(ReplayStore, bucketReplayStore(memoryBucket())),
        );
        expect(summary.persons_found).toBe(1);
        expect(yield* publish(writer)).toBe("published");
        expect(yield* visits).toEqual(
          VISITS.filter((visit) => !visit.startsWith("a2")),
        );
      }),
    ),
  );
});
