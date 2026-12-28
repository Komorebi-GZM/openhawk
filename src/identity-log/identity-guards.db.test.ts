import { expect } from "@effect/vitest";
import { Effect } from "effect";

import type { BuildWriter } from "../server/storage/identity-build.ts";
import { onEachDatabase } from "../server/testing/databases.ts";
import {
  VISITS,
  compact,
  compactBuild,
  eraseEvents,
  publish,
  published,
  recover,
  startWithMergedPeople,
  visits,
  withWriter,
} from "../server/testing/identity-lake.ts";
import { IdentityBuilds } from "./identity-builds.ts";
import { IdentityCandidates } from "./identity-candidates.ts";

onEachDatabase("identity publisher guards", (it) => {
  it.effect(
    "ignores a late promotion of a batch in a build since replaced",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* startWithMergedPeople;
          expect(yield* publish(writer)).toBe("published");
          yield* eraseEvents("a50");
          const builds = yield* IdentityBuilds;
          const all =
            yield* Effect.context<
              Effect.Services<ReturnType<typeof compact>>
            >();
          const others: string[] = [];
          const overtake = Effect.gen(function* () {
            others.push(yield* publish(writer), yield* compact(writer));
          }).pipe(Effect.provideContext(all), Effect.orDie);
          const late = yield* publish(writer).pipe(
            Effect.provideService(IdentityBuilds, {
              ...builds,
              promote: (projectId, pending) =>
                Effect.andThen(overtake, builds.promote(projectId, pending)),
            }),
          );
          expect(others).toEqual(["published", "promoted"]);
          expect(yield* visits).toEqual(VISITS);
          expect(late).toBe("raced");
          yield* recover(writer);
          expect(yield* visits).toEqual(VISITS);
        }),
      ),
    120_000,
  );

  it.effect(
    "leaves a compaction to the live worker that is writing it",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          const all =
            yield* Effect.context<
              Effect.Services<ReturnType<typeof compact>>
            >();
          const others: string[] = [];
          const second = Effect.gen(function* () {
            others.push(yield* compact(writer));
          }).pipe(Effect.provideContext(all), Effect.orDie);
          let appends = 0;
          const interrupted: BuildWriter = {
            ...writer,
            append: (rows) =>
              Effect.suspend(() => {
                appends += 1;
                return appends === 1
                  ? Effect.andThen(second, writer.append(rows))
                  : writer.append(rows);
              }),
          };
          expect(yield* compact(interrupted)).toBe("promoted");
          expect(others).toEqual(["busy"]);
          expect(yield* visits).toEqual(VISITS);
        }),
      ),
    120_000,
  );

  it.effect(
    "keeps a compaction from replacing a build with a batch pending",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          yield* eraseEvents("a50");
          const builds = yield* IdentityBuilds;
          const candidates = yield* IdentityCandidates;
          const all =
            yield* Effect.context<
              Effect.Services<ReturnType<typeof compact>>
            >();
          const compactions: string[] = [];
          const late = yield* publish(writer).pipe(
            Effect.provideService(IdentityBuilds, {
              ...builds,
              recordPending: (projectId, pointer, pending) =>
                Effect.gen(function* () {
                  const recorded: boolean[] = [];
                  const record = Effect.gen(function* () {
                    if (recorded.length === 0) {
                      recorded.push(
                        yield* builds.recordPending(
                          projectId,
                          pointer,
                          pending,
                        ),
                      );
                    }
                  });
                  compactions.push(
                    yield* compact(writer).pipe(
                      Effect.provideService(IdentityCandidates, {
                        ...candidates,
                        swap: (key, read) =>
                          Effect.andThen(record, candidates.swap(key, read)),
                      }),
                      Effect.provideContext(all),
                      Effect.orDie,
                    ),
                  );
                  return recorded.includes(true);
                }),
            }),
          );
          expect(late).toBe("published");
          expect(compactions).toEqual(["waiting"]);
          yield* recover(writer);
          expect(yield* visits).toEqual(VISITS);
        }),
      ),
    120_000,
  );

  it.effect(
    "gives a compaction that holds the lease its first swap",
    () =>
      withWriter((writer) =>
        Effect.gen(function* () {
          yield* published(writer);
          yield* eraseEvents("a50");
          const builds = yield* IdentityBuilds;
          const candidates = yield* IdentityCandidates;
          const all =
            yield* Effect.context<
              Effect.Services<ReturnType<typeof compactBuild>>
            >();
          const compactions: Effect.Success<ReturnType<typeof compactBuild>>[] =
            [];
          const late = yield* publish(writer).pipe(
            Effect.provideService(IdentityBuilds, {
              ...builds,
              claimBatch: (projectId, pointer) =>
                Effect.gen(function* () {
                  const claims: boolean[] = [];
                  const claim = Effect.gen(function* () {
                    if (claims.length === 0) {
                      claims.push(yield* builds.claimBatch(projectId, pointer));
                    }
                  });
                  compactions.push(
                    yield* compactBuild(writer).pipe(
                      Effect.provideService(IdentityCandidates, {
                        ...candidates,
                        start: (key, workerMs) =>
                          Effect.tap(candidates.start(key, workerMs), () =>
                            candidates.takeLease(key, {
                              ms: 60_000,
                              maxMs: 60_000,
                            }),
                          ),
                        swap: (key, read) =>
                          Effect.andThen(claim, candidates.swap(key, read)),
                      }),
                      Effect.provideContext(all),
                      Effect.orDie,
                    ),
                  );
                  return claims.includes(true);
                }),
            }),
          );
          expect(compactions).toMatchObject([{ kind: "promoted", losses: 0 }]);
          expect(late).toBe("raced");
          yield* recover(writer);
          expect(yield* visits).toEqual(VISITS);
        }),
      ),
    120_000,
  );
});
