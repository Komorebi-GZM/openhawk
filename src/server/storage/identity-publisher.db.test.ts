import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { visibleBuildRows } from "../testing/identity-build.ts";
import {
  reset,
  inArchive,
  withLake,
  publishOnce,
  publish,
  compact,
  withCatalog,
  counting,
  matchesOracle,
  buildMatchesPg,
  record,
  fence,
  merge,
  visible,
  candidateRow,
  once,
  hook,
  ANY,
  setup,
} from "../testing/identity-publisher-db.ts";
import { query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import type { BuildWriter } from "./identity-build.ts";
import type { LakeSeqQuery } from "./identity-log.ts";
import { identityState } from "./identity-log.ts";
import {
  CATCHUPS_BEFORE_LEASE,
  readPointer,
} from "./identity-publisher-pointer.ts";
import {
  compactIdentityBuild,
  publishIdentityBuild,
} from "./identity-publisher.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })(
  "identity publisher: swap and catch-up",
  (it) => {
    it.effect(
      "continuous intake still reaches the swap while writes continue",
      () =>
        withCatalog((_catalog, base) =>
          Effect.gen(function* test() {
            yield* setup(base);
            const { writer, bases } = counting(base);
            let writes = 0;
            let swapAt = -1;
            const afterWrite = yield* hook(
              Effect.gen(function* arrivals() {
                writes += 1;
                if (writes > 12) {
                  return;
                }
                yield* merge(`continuing${String(writes)}`, writes + 40);
              }),
            );
            const beforeSwap = yield* hook(
              Effect.sync(() => {
                if (swapAt < 0) {
                  swapAt = writes;
                }
              }),
            );
            const result = yield* compact(
              writer,
              { soft: ANY },
              { afterWrite, beforeSwap },
            );
            yield* matchesOracle;
            expect(result.kind).toBe("promoted");
            expect(swapAt).toBe(2);
            expect(writes).toBe(2);
            expect(bases.size).toBe(1);
            expect((yield* identityState(1))?.build?.batch).toBe(1);
          }),
        ),
      60_000,
    );

    it.effect(
      "promotes within the bound while arrivals follow every base chunk, catch-up and verify",
      () =>
        withCatalog((_catalog, base) =>
          Effect.gen(function* test() {
            yield* setup(base);
            const sql = yield* PgClient.PgClient;
            let arrivals = 0;
            let inside = false;
            const arrive = Effect.gen(function* arrival() {
              if (inside) {
                return;
              }
              inside = true;
              arrivals += 1;
              const alias = `arr${String(arrivals)}`;
              yield* merge(alias, (arrivals % 40) + 1);
              sentRows.push(record(1000 + arrivals, alias));
              if (arrivals % 2 === 0) {
                yield* fence(`a${String((arrivals % 40) + 1)}`);
              }
              if (arrivals % 3 === 0) {
                yield* inArchive(
                  withLake((lake) => publishIdentityBuild(1, base, lake)),
                );
              }
              if (arrivals % 5 === 0) {
                yield* matchesOracle;
              }
              inside = false;
            }).pipe(
              Effect.provideService(PgClient.PgClient, sql),
              Effect.orDie,
            );
            const { writer, bases } = counting(base);
            let appends = 0;
            const busy: BuildWriter = {
              ...writer,
              append: (rows) =>
                Effect.gen(function* append() {
                  yield* writer.append(rows);
                  appends += 1;
                  yield* arrive;
                }),
            };
            const noisy =
              (inner: LakeSeqQuery): LakeSeqQuery =>
              (text) =>
                Effect.tap(inner(text), () => arrive);
            const result = yield* inArchive(
              withLake((lake) =>
                compactIdentityBuild(1, busy, noisy(lake), {
                  soft: ANY,
                  chunkRows: 100,
                }),
              ),
            );
            expect(result.kind).toBe("promoted");
            expect(appends).toBeGreaterThan(5);
            expect(arrivals).toBeGreaterThan(5);
            expect(bases.size).toBe(1);
            if (result.kind === "promoted") {
              expect(result.build.batch).toBeLessThanOrEqual(
                CATCHUPS_BEFORE_LEASE + 1,
              );
            }
            const state = yield* identityState(1);
            expect(state?.published).toBeLessThanOrEqual(state?.head ?? 0);
            yield* matchesOracle;
            expect((yield* publish(base))[0]).toBe("published");
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      180_000,
    );

    it.effect(
      "swaps with unpublished changes above the target and serves them from the inline delta",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            expect(yield* visible).toContain(record(1, "a1").uuid);
            let writes = 0;
            const afterWrite = yield* hook(
              Effect.gen(function* arrivals() {
                writes += 1;
                if (writes === 1) {
                  yield* merge("x1", 3);
                } else if (writes === 2) {
                  yield* fence("a1");
                }
              }),
            );
            const result = yield* compact(
              writer,
              { soft: ANY },
              { afterWrite },
            );
            expect(result.kind).toBe("promoted");
            const state = yield* identityState(1);
            expect(state?.published).toBeLessThan(state?.head ?? 0);
            expect(
              visibleBuildRows.filter(
                (row) =>
                  row.build_id === state?.build?.id &&
                  row.distinct_id === "a1" &&
                  row.cutoff_received_at !== null,
              ),
            ).toEqual([]);
            expect(yield* visible).not.toContain(record(1, "a1").uuid);
            yield* matchesOracle;
            expect((yield* publish(writer))[0]).toBe("published");
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "refuses a batch-0 swap once the head passed the capture, and catches up first",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            const beforeSwap = yield* hook(
              once(fence("a1").pipe(Effect.asVoid)),
            );
            const result = yield* compact(
              writer,
              { soft: ANY },
              { beforeSwap },
            );
            expect(result.kind).toBe("promoted");
            const state = yield* identityState(1);
            expect(state?.build?.batch).toBe(1);
            expect(state?.published).toBe(state?.head);
            expect(
              visibleBuildRows.some(
                (row) =>
                  row.build_id === state?.build?.id &&
                  row.batch === 1 &&
                  row.distinct_id === "a1" &&
                  row.cutoff_received_at !== null,
              ),
            ).toBe(true);
            expect(yield* visible).not.toContain(record(1, "a1").uuid);
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "takes the lease when ready but a hot batch is pending, and takes it back after a lapse",
      () =>
        withCatalog((catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            catalog.state.hold = true;
            yield* fence("a1");
            expect(yield* publish(writer)).toEqual(["pending"]);
            expect((yield* compact(writer, { soft: ANY })).kind).toBe(
              "waiting",
            );
            catalog.state.hold = false;
            catalog.release();
            expect((yield* compact(writer, { soft: ANY })).kind).toBe(
              "waiting",
            );
            expect((yield* candidateRow)[0]?.losses).toBe(0);
            expect((yield* readPointer(1))?.leased).toBe(true);
            expect((yield* publishOnce(writer)).kind).toBe("published");
            yield* fence("a3");
            expect((yield* publishOnce(writer)).kind).toBe("current");
            yield* matchesOracle;
            yield* query(
              "update basin_identity_candidates set lease_until = now() - interval '1 second' where project_id = 1",
            );
            let leased: boolean | undefined;
            const beforeSwap = yield* hook(
              once(
                Effect.gen(function* look() {
                  leased = (yield* readPointer(1))?.leased;
                }),
              ),
            );
            expect(
              (yield* compact(writer, { soft: ANY }, { beforeSwap })).kind,
            ).toBe("promoted");
            expect(leased).toBe(true);
            yield* matchesOracle;
            expect((yield* publish(writer))[0]).toBe("current");
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "takes the lease after repeated catch-ups even without a lost compare-and-set",
      () =>
        withCatalog((_catalog, base) =>
          Effect.gen(function* test() {
            yield* setup(base);
            const { writer, bases } = counting(base);
            const hot: string[] = [];
            let writes = 0;
            const afterWrite = yield* hook(
              Effect.gen(function* rival() {
                writes += 1;
                yield* fence(`a${String(writes + 60)}`);
                hot.push(
                  (yield* inArchive(
                    withLake((lake) => publishIdentityBuild(1, base, lake)),
                  )).kind,
                );
              }),
            );
            const result = yield* compact(
              writer,
              { soft: ANY },
              { afterWrite },
            );
            expect(result.kind).toBe("promoted");
            if (result.kind === "promoted") {
              expect(result.losses).toBe(0);
              expect(result.build.batch).toBeLessThanOrEqual(
                CATCHUPS_BEFORE_LEASE + 1,
              );
            }
            expect(hot.slice(0, CATCHUPS_BEFORE_LEASE)).toEqual(
              Array.from({ length: CATCHUPS_BEFORE_LEASE }, () => "published"),
            );
            expect(hot.at(-1)).toBe("current");
            expect(bases.size).toBe(1);
            yield* matchesOracle;
            expect((yield* publish(base))[0]).toBe("published");
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );
  },
);
