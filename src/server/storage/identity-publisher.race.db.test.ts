import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { icebergManifests } from "icebird";

import { adminLayer } from "../testing/admin-database.ts";
import { visibleBuildRows } from "../testing/identity-build.ts";
import {
  reset,
  inArchive,
  withLake,
  publishOnce,
  publish,
  compact,
  collect,
  withCatalog,
  counting,
  matchesOracle,
  buildMatchesPg,
  record,
  fence,
  advance,
  merge,
  visible,
  registry,
  candidateRow,
  once,
  hook,
  ANY,
  setup,
} from "../testing/identity-publisher-db.ts";
import type { CompactStep } from "../testing/identity-publisher-faults.ts";
import { crashOf } from "../testing/identity-publisher-faults.ts";
import { query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { identityState } from "./identity-log.ts";
import {
  LEASE_AFTER_LOSSES,
  deltaOf,
  readPointer,
} from "./identity-publisher-pointer.ts";
import { publishIdentityBuild } from "./identity-publisher.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })(
  "identity publisher: bounds and crashes",
  (it) => {
    it.effect(
      "promotes a compaction past a hot-path publish and an erasure made during it, by catch-up, never rebuilding the base",
      () =>
        withCatalog((_catalog, base) =>
          Effect.gen(function* test() {
            const before = yield* setup(base);
            const { writer, bases } = counting(base);
            let hot = "";
            const during = yield* hook(
              once(
                Effect.gen(function* rival() {
                  yield* fence("a1");
                  yield* merge("x1", 3);
                  hot = (yield* inArchive(
                    withLake((lake) => publishIdentityBuild(1, base, lake)),
                  )).kind;
                  yield* matchesOracle;
                  yield* fence("a3");
                  yield* matchesOracle;
                }),
              ),
            );
            const result = yield* compact(
              writer,
              { soft: ANY },
              { afterWrite: during },
            );
            expect(hot).toBe("published");
            expect(result.kind).toBe("promoted");
            if (result.kind !== "promoted") {
              return;
            }
            expect(result.losses).toBe(0);
            expect(result.build.id).not.toBe(before?.build?.id);
            expect(result.build.batch).toBe(1);
            expect(bases.size).toBe(1);
            yield* buildMatchesPg;
            yield* matchesOracle;
            expect(yield* visible).toEqual([
              record(2, "u1").uuid,
              record(4, "x1").uuid,
            ]);
            expect(yield* registry).toEqual(
              expect.arrayContaining([
                { build_id: before?.build?.id, state: "retired" },
                { build_id: result.build.id, state: "active" },
              ]),
            );
            const pointer = yield* readPointer(1);
            expect(pointer?.baseRows).toBe(result.build.base?.rows);
            expect(pointer?.baseAgeMs).not.toBeNull();
            expect(
              deltaOf(pointer ?? (yield* Effect.die("no pointer"))).rows,
            ).toBe(result.build.rows - (result.build.base?.rows ?? 0));
          }),
        ),
      120_000,
    );

    it.effect(
      "bounds promotion under successive swap losses while events and erasures continue",
      () =>
        withCatalog((_catalog, base) =>
          Effect.gen(function* test() {
            yield* setup(base);
            const { writer, bases } = counting(base);
            const hot: string[] = [];
            let attempts = 0;
            const beforeSwap = yield* hook(
              Effect.gen(function* rival() {
                attempts += 1;
                yield* merge(`late${String(attempts)}`, attempts + 10);
                sentRows.push(
                  record(100 + attempts, `late${String(attempts)}`),
                );
                yield* fence(`a${String(attempts + 20)}`);
                hot.push(
                  (yield* inArchive(
                    withLake((lake) => publishIdentityBuild(1, base, lake)),
                  )).kind,
                );
                yield* matchesOracle;
              }),
            );
            const result = yield* compact(
              writer,
              { soft: ANY },
              { beforeSwap },
            );
            expect(result.kind).toBe("promoted");
            if (result.kind !== "promoted") {
              return;
            }
            expect(result.losses).toBe(LEASE_AFTER_LOSSES);
            expect(attempts).toBe(LEASE_AFTER_LOSSES + 1);
            expect(hot).toEqual([
              ...Array.from({ length: LEASE_AFTER_LOSSES }, () => "published"),
              "current",
            ]);
            expect(bases.size).toBe(1);
            expect(result.build.batch).toBe(LEASE_AFTER_LOSSES);
            yield* matchesOracle;
            expect((yield* readPointer(1))?.leased).toBe(false);
            expect((yield* publish(base))[0]).toBe("published");
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "loses the swap when only a hot ordinal was claimed meanwhile, then wins without a new base",
      () =>
        withCatalog((_catalog, base) =>
          Effect.gen(function* test() {
            const before = yield* setup(base);
            const { writer, bases } = counting(base);
            yield* fence("a1");
            expect((yield* publish(base))[0]).toBe("published");
            const beforeSwap = yield* hook(
              once(
                Effect.gen(function* claimOnly() {
                  const exit = yield* Effect.exit(
                    publishOnce(
                      base,
                      {},
                      { afterWrite: Effect.die("hot publisher died") },
                    ),
                  );
                  expect(Exit.isFailure(exit)).toBe(true);
                }),
              ),
            );
            yield* fence("a3");
            const result = yield* compact(
              writer,
              { soft: ANY },
              { beforeSwap },
            );
            expect(result.kind).toBe("promoted");
            if (result.kind === "promoted") {
              expect(result.losses).toBe(1);
              expect(result.build.id).not.toBe(before?.build?.id);
            }
            expect(bases.size).toBe(1);
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "keeps the bound when Basin lags the leased catch-up, the lease lapses and a hot batch is pending",
      () =>
        withCatalog((catalog, base) =>
          Effect.gen(function* test() {
            yield* setup(base);
            const { writer, bases } = counting(base);
            let attempts = 0;
            const hotOnce = () =>
              inArchive(
                withLake((lake) => publishIdentityBuild(1, base, lake)),
              );
            const beforeSwap = yield* hook(
              Effect.gen(function* rival() {
                attempts += 1;
                if (attempts > LEASE_AFTER_LOSSES) {
                  return;
                }
                yield* merge(`late${String(attempts)}`, attempts + 10);
                yield* fence(`a${String(attempts + 20)}`);
                expect((yield* hotOnce()).kind).toBe("published");
                if (attempts === LEASE_AFTER_LOSSES) {
                  catalog.state.hold = true;
                }
              }),
            );
            const first = yield* compact(writer, { soft: ANY }, { beforeSwap });
            expect(first.kind).toBe("waiting");
            expect((yield* candidateRow)[0]?.losses).toBe(LEASE_AFTER_LOSSES);
            expect((yield* readPointer(1))?.leased).toBe(true);
            yield* matchesOracle;
            yield* query(
              "update basin_identity_candidates set lease_until = now() - interval '1 second' where project_id = 1",
            );
            yield* fence("a60");
            expect((yield* hotOnce()).kind).toBe("pending");
            catalog.state.hold = false;
            catalog.release();
            yield* matchesOracle;
            expect((yield* compact(writer, { soft: ANY })).kind).toBe(
              "waiting",
            );
            expect((yield* candidateRow)[0]?.losses).toBe(LEASE_AFTER_LOSSES);
            expect((yield* readPointer(1))?.leased).toBe(true);
            expect((yield* hotOnce()).kind).toBe("published");
            yield* fence("a61");
            expect((yield* hotOnce()).kind).toBe("current");
            yield* matchesOracle;
            const last = yield* compact(writer, { soft: ANY }, { beforeSwap });
            expect(last.kind).toBe("promoted");
            if (last.kind === "promoted") {
              expect(last.losses).toBe(LEASE_AFTER_LOSSES);
            }
            expect(bases.size).toBe(1);
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "survives a crash at every compaction step, and GC reclaims what the crashes left",
      () =>
        withCatalog((catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            const steps: CompactStep[] = [
              "claim",
              "base-write",
              "base-record",
              "base-verify",
              "catchup-claim",
              "catchup-write",
              "catchup-record",
              "catchup-verify",
              "swap",
            ];
            for (const [index, step] of steps.entries()) {
              yield* fence(`a${String(index + 10)}`);
              expect((yield* publish(writer))[0], step).toBe("published");
              const before = yield* identityState(1);
              const during = yield* hook(
                once(advance(writer, `a${String(index + 100)}`)),
              );
              const crashed = yield* crashOf(
                compact(
                  writer,
                  { soft: ANY, workerMs: 0 },
                  { crashAt: step, afterWrite: during },
                ),
              );
              expect(crashed, step).toBe(step);
              expect((yield* identityState(1))?.build?.id, step).toBe(
                before?.build?.id,
              );
              yield* matchesOracle;
              const kinds: string[] = [];
              for (
                let round = 0;
                round < 4 && !kinds.includes("promoted");
                round += 1
              ) {
                kinds.push((yield* compact(writer, { soft: ANY })).kind);
              }
              expect(kinds, step).toContain("promoted");
              expect(yield* candidateRow, step).toEqual([]);
              yield* buildMatchesPg;
              yield* matchesOracle;
            }
            const active = (yield* identityState(1))?.build?.id;
            const leftovers = (yield* registry).filter(
              (row) => row.state === "retired",
            );
            expect(leftovers.length).toBeGreaterThan(steps.length);
            const entries = Effect.promise(async () => {
              const metadata = catalog.metadata();
              const manifests =
                metadata === undefined
                  ? []
                  : await icebergManifests({
                      metadata,
                      resolver: catalog.resolver,
                    });
              return new Map(
                manifests.flatMap((manifest) =>
                  manifest.entries
                    .filter((entry) => entry.status !== 2)
                    .map((entry) => [
                      entry.data_file.file_path,
                      `${String(entry.sequence_number)}/${String(entry.snapshot_id)}/${String(entry.data_file.record_count)}`,
                    ]),
                ),
              );
            });
            const filesBefore = yield* entries;
            const collected = yield* collect(writer);
            expect(new Set(collected.builds)).toEqual(
              new Set(leftovers.map((row) => row.build_id)),
            );
            expect(catalog.state.droppedFiles).toBeGreaterThan(0);
            const filesAfter = yield* entries;
            expect(filesAfter.size).toBe(
              filesBefore.size - catalog.state.droppedFiles,
            );
            for (const [path, shape] of filesAfter) {
              expect(filesBefore.get(path), path).toBe(shape);
              expect(shape).not.toMatch(/^(?:null|undefined)\//u);
            }
            expect(
              new Set(visibleBuildRows.map((row) => row.build_id)),
            ).toEqual(new Set([active]));
            expect(
              (yield* registry).filter((row) => row.state === "retired"),
            ).toEqual([]);
            yield* matchesOracle;
            expect((yield* collect(writer)).builds).toEqual([]);
          }),
        ),
      300_000,
    );
  },
);
