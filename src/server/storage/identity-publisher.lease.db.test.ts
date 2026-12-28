import { beforeEach, expect, layer } from "@effect/vitest";
import { Cause, Deferred, Effect } from "effect";

import { IdentityCandidates } from "../../identity-log/identity-candidates.ts";
import { adminLayer } from "../testing/admin-database.ts";
import {
  reset,
  inArchive,
  withLake,
  publishOnce,
  publish,
  compact,
  collect,
  withCatalog,
  read,
  status,
  oracle,
  ROWS,
  matchesOracle,
  buildMatchesPg,
  fence,
  advance,
  registry,
  candidateRow,
  rowsOfBuild,
  once,
  hook,
  ANY,
  setup,
} from "../testing/identity-publisher-db.ts";
import { crashOf } from "../testing/identity-publisher-faults.ts";
import { query } from "../testing/persons-fixture.ts";
import { identityState } from "./identity-log.ts";
import {
  compactIdentityBuild,
  publishIdentityBuild,
} from "./identity-publisher.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })(
  "identity publisher: races, leases, rollback and pins",
  (it) => {
    it.effect(
      "lets only one of two racing hot publishers, and one of two compactors, move the pointer",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            yield* fence("a1");
            let inner = "";
            const rival = yield* hook(
              Effect.gen(function* race() {
                inner = (yield* inArchive(
                  withLake((lake) => publishIdentityBuild(1, writer, lake)),
                )).kind;
              }),
            );
            const outer = yield* publishOnce(writer, {}, { afterWrite: rival });
            expect([inner, outer.kind].toSorted()).toEqual([
              "published",
              "raced",
            ]);
            yield* matchesOracle;
            yield* publish(writer);
            yield* buildMatchesPg;
            yield* fence("a3");
            expect((yield* publish(writer))[0]).toBe("published");
            expect((yield* identityState(1))?.build?.batch).toBeGreaterThan(0);
            let second = "";
            const compactor = yield* hook(
              once(
                Effect.gen(function* race() {
                  second = (yield* compact(writer, { soft: ANY })).kind;
                }),
              ),
            );
            const first = yield* compact(
              writer,
              { soft: ANY },
              { afterWrite: compactor },
            );
            expect(second).toBe("busy");
            expect(first.kind).toBe("promoted");
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "lets an expired publish lease go, so a dead compactor never blocks the hot path",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            const crashed = yield* crashOf(
              compact(writer, { soft: ANY, workerMs: 0 }, { crashAt: "swap" }),
            );
            expect(crashed).toBe("swap");
            yield* query(
              "update basin_identity_candidates set losses = 3, lease_until = now() + interval '1 hour' where project_id = 1",
            );
            yield* fence("a1");
            expect(yield* publish(writer)).toEqual(["current"]);
            yield* matchesOracle;
            yield* query(
              "update basin_identity_candidates set lease_until = now() - interval '1 second' where project_id = 1",
            );
            expect((yield* publish(writer))[0]).toBe("published");
            yield* buildMatchesPg;
            yield* matchesOracle;
            const resumed = yield* compact(writer, { soft: ANY });
            expect(resumed.kind).toBe("promoted");
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect("lets the next run take over from one that timed out", () =>
      withCatalog((_catalog, writer) =>
        Effect.gen(function* test() {
          yield* setup(writer);
          const checking = yield* Deferred.make<"timed out">();
          const stuck = Effect.andThen(
            Deferred.succeed(checking, "timed out"),
            Effect.never,
          );
          const stopped = yield* inArchive(
            compactIdentityBuild(1, writer, () => stuck, { soft: ANY }).pipe(
              Effect.raceFirst(Deferred.await(checking)),
            ),
          );
          expect(stopped).toBe("timed out");
          expect(yield* candidateRow).toHaveLength(1);
          expect((yield* compact(writer, { soft: ANY })).kind).toBe("promoted");
          yield* buildMatchesPg;
          yield* matchesOracle;
        }),
      ),
    );

    it.effect(
      "doesn't wait forever for a claim that can't be released",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            const released = yield* inArchive(
              withLake((lake) =>
                compactIdentityBuild(1, writer, lake, { soft: ANY }),
              ).pipe(
                Effect.updateService(IdentityCandidates, (candidates) => ({
                  ...candidates,
                  endWorker: () => Effect.never,
                })),
                Effect.flip,
              ),
            );
            expect(released).toBeInstanceOf(Cause.TimeoutError);
            yield* matchesOracle;
          }),
        ),
      20_000,
    );

    it.effect(
      "rolls back a compaction whose base or catch-up Basin never showed, and GC reclaims it",
      () =>
        withCatalog((catalog, writer) =>
          Effect.gen(function* test() {
            const before = yield* setup(writer);
            for (const stage of ["base", "catchup"] as const) {
              const during =
                stage === "catchup"
                  ? yield* hook(
                      once(
                        Effect.gen(function* holdCatchUp() {
                          yield* advance(writer, "a3");
                          catalog.state.hold = true;
                        }),
                      ),
                    )
                  : Effect.void;
              catalog.state.hold = stage === "base";
              const waiting = yield* compact(
                writer,
                { soft: ANY },
                { afterWrite: during },
              );
              expect(waiting.kind, stage).toBe("waiting");
              const candidate = (yield* candidateRow)[0]?.build_id;
              expect((yield* identityState(1))?.build?.id, stage).toBe(
                before?.build?.id,
              );
              yield* matchesOracle;
              expect(
                (yield* compact(writer, { soft: ANY, pendingTimeoutMs: 0 }))
                  .kind,
                stage,
              ).toBe("abandoned");
              expect(yield* candidateRow).toEqual([]);
              expect(yield* registry).toContainEqual({
                build_id: candidate,
                state: "retired",
              });
              expect((yield* identityState(1))?.build?.id, stage).toBe(
                before?.build?.id,
              );
              catalog.state.hold = false;
              catalog.release();
              expect(rowsOfBuild(candidate), stage).toBeGreaterThan(0);
              yield* matchesOracle;
              expect((yield* collect(writer)).builds, stage).toEqual([
                candidate,
              ]);
              expect(rowsOfBuild(candidate), stage).toBe(0);
              yield* matchesOracle;
            }
            expect((yield* compact(writer, { soft: ANY })).kind).toBe(
              "promoted",
            );
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "keeps a paused reader's build through a swap and GC, then collects it once released",
      () =>
        withCatalog((catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            for (let round = 1; round <= 3; round += 1) {
              yield* fence(`a${String(round + 30)}`);
              expect((yield* publish(writer))[0]).toBe("published");
              const old = (yield* identityState(1))?.build?.id;
              const pausedAt = yield* hook(
                once(
                  Effect.gen(function* whilePaused() {
                    const pins = yield* query<{ build_id: string }>(
                      "select build_id from basin_identity_pins where project_id = 1",
                    );
                    expect(pins).toEqual([{ build_id: old }]);
                    expect((yield* compact(writer, { soft: ANY })).kind).toBe(
                      "promoted",
                    );
                    const collected = yield* collect(writer);
                    expect(collected.builds).not.toContain(old);
                    expect(rowsOfBuild(old)).toBeGreaterThan(0);
                  }),
                ),
              );
              const rows = (yield* read(ROWS, {
                beforePin: Effect.void,
                beforeLakeQuery: pausedAt,
              })).rows;
              expect(rows).toEqual(yield* oracle(ROWS));
              expect(yield* query("select 1 from basin_identity_pins")).toEqual(
                [],
              );
              expect((yield* collect(writer)).builds).toContain(old);
              expect(rowsOfBuild(old)).toBe(0);
              yield* matchesOracle;
            }
            yield* fence("a40");
            expect((yield* publish(writer))[0]).toBe("published");
            const old = (yield* identityState(1))?.build?.id;
            const dropped = catalog.state.droppedRows;
            const lapse = yield* hook(
              once(
                Effect.gen(function* lapse() {
                  expect((yield* compact(writer, { soft: ANY })).kind).toBe(
                    "promoted",
                  );
                  yield* query(
                    "update basin_identity_pins set expires_at = now() - interval '1 second'",
                  );
                  expect((yield* collect(writer)).builds).toContain(old);
                }),
              ),
            );
            expect(
              yield* status(ROWS, {
                beforePin: Effect.void,
                beforeLakeQuery: lapse,
              }),
            ).toBe(503);
            expect(catalog.state.droppedRows).toBeGreaterThan(dropped);
            expect(rowsOfBuild(old)).toBe(0);
            yield* matchesOracle;
          }),
        ),
      180_000,
    );

    it.effect(
      "pins the build in the statement that reads the pointer, across swaps before and after it",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            const first = (yield* identityState(1))?.build?.id;
            const swapBeforePin = yield* hook(
              once(
                Effect.gen(function* swap() {
                  const during = yield* hook(once(advance(writer, "a3")));
                  const result = yield* compact(
                    writer,
                    { soft: ANY },
                    { afterWrite: during },
                  );
                  expect(result.kind).toBe("promoted");
                  expect(result.kind === "promoted" && result.build.batch).toBe(
                    1,
                  );
                }),
              ),
            );
            let second: string | undefined;
            const swapBeforeLakeQuery = yield* hook(
              once(
                Effect.gen(function* swapAgain() {
                  second = (yield* identityState(1))?.build?.id;
                  expect(second).not.toBe(first);
                  expect((yield* compact(writer, { soft: ANY })).kind).toBe(
                    "promoted",
                  );
                  const collected = yield* collect(writer);
                  expect(collected.builds).toContain(first);
                  expect(collected.builds).not.toContain(second);
                }),
              ),
            );
            const rows = (yield* read(ROWS, {
              beforePin: swapBeforePin,
              beforeLakeQuery: swapBeforeLakeQuery,
            })).rows;
            expect(rows).toEqual(yield* oracle(ROWS));
            expect((yield* collect(writer)).builds).toEqual([second]);
            yield* matchesOracle;
          }),
        ),
      120_000,
    );
  },
);
