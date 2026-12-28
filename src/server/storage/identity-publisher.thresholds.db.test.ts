import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import type { DeltaThresholds } from "../../identity-log/identity-builds.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { visibleBuildRows } from "../testing/identity-build.ts";
import {
  reset,
  publishOnce,
  publish,
  compact,
  compactAll,
  withCatalog,
  matchesOracle,
  buildMatchesPg,
  record,
  seedMerged,
  fence,
  advance,
  merge,
  visible,
  hook,
  NEVER,
  ANY,
  setup,
} from "../testing/identity-publisher-db.ts";
import { query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import type { BuildWriter } from "./identity-build.ts";
import { identityState } from "./identity-log.ts";
import { deltaOf, readPointer } from "./identity-publisher-pointer.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })(
  "identity publisher: thresholds and post-capture aliases",
  (it) => {
    it.effect(
      "starts compactions on each soft threshold and forces one on a hard threshold",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            const due = (soft: DeltaThresholds) =>
              Effect.map(compactAll(writer, { soft }), (results) =>
                results.map((entry) => entry.result.kind),
              );
            expect(yield* due(NEVER)).toEqual([]);
            expect(yield* due({ ...NEVER, rows: 1 })).toEqual(["promoted"]);
            expect((yield* identityState(1))?.build?.batch).toBe(0);
            yield* matchesOracle;
            yield* fence("a40");
            yield* publish(writer);
            expect(yield* due(NEVER)).toEqual([]);
            expect(yield* due({ ...NEVER, bytes: 1 })).toEqual(["promoted"]);
            yield* matchesOracle;
            yield* fence("a41");
            yield* publish(writer);
            expect(yield* due({ ...NEVER, files: 2 })).toEqual([]);
            yield* fence("a42");
            yield* publish(writer);
            expect((yield* identityState(1))?.build?.batch).toBe(2);
            expect(yield* due({ ...NEVER, files: 2 })).toEqual(["promoted"]);
            yield* matchesOracle;
            yield* fence("a43");
            yield* publish(writer);
            const hour = { ...NEVER, ageMs: 3_600_000 };
            expect(yield* due(hour)).toEqual([]);
            yield* query(
              "update basin_identity_state set build_base_at = now() - interval '2 hours' where project_id = 1",
            );
            expect(yield* due(hour)).toEqual(["promoted"]);
            yield* matchesOracle;
            yield* fence("a44");
            yield* publish(writer);
            const extended = (yield* identityState(1))?.build;
            yield* fence("a45");
            const hard = yield* publishOnce(writer, {
              hard: { ...NEVER, rows: 1 },
            });
            expect(hard.kind).toBe("published");
            const after = (yield* identityState(1))?.build;
            expect(after?.id).not.toBe(extended?.id);
            expect(after?.batch).toBe(0);
            yield* fence("a46");
            yield* publish(writer);
            yield* fence("a47");
            expect((yield* publishOnce(writer, { soft: ANY })).kind).toBe(
              "published",
            );
            expect((yield* identityState(1))?.build?.batch).toBe(2);
            expect((yield* publishOnce(writer, { soft: ANY })).kind).toBe(
              "current",
            );
            expect((yield* identityState(1))?.build?.batch).toBe(2);
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      180_000,
    );

    it.effect(
      "grows the delta to the hard cap, then the hot path compacts",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            const hard = { ...NEVER, rows: 12 };
            let compactions = 0;
            for (let index = 1; index <= 16; index += 1) {
              const pointer = yield* readPointer(1);
              yield* fence(`a${String(index + 50)}`);
              const result = yield* publishOnce(writer, {
                hard,
              });
              expect(result.kind).toBe("published");
              const build = (yield* identityState(1))?.build;
              if (
                deltaOf(pointer ?? (yield* Effect.die("no pointer"))).rows >=
                hard.rows
              ) {
                compactions += 1;
                expect(build?.id).not.toBe(pointer?.buildId);
                expect(build?.batch).toBe(0);
              } else {
                expect(build?.id).toBe(pointer?.buildId);
                expect(build?.batch).toBe((pointer?.batch ?? 0) + 1);
              }
              yield* matchesOracle;
            }
            expect(compactions).toBeGreaterThanOrEqual(2);
            yield* buildMatchesPg;
          }),
        ),
      180_000,
    );

    for (const prefix of ["z", "0"]) {
      it.effect(
        `ends the base after the captured set while aliases sorting ${prefix === "z" ? "above" : "below"} the frontier arrive`,
        () =>
          withCatalog((_catalog, base) =>
            Effect.gen(function* test() {
              const sql = yield* PgClient.PgClient;
              yield* seedMerged(2);
              sentRows.push(record(1, "a1"), record(2, "u1"), record(3, "a2"));
              expect((yield* publish(base))[0]).toBe("published");
              yield* advance(base, "a1");
              const captured = (yield* identityState(1))?.head;
              let wrote = 0;
              let appends = 0;
              let swapAt = -1;
              const writer: BuildWriter = {
                ...base,
                append: (rows) =>
                  Effect.gen(function* arrivals() {
                    yield* base.append(rows);
                    if (
                      rows[0]?.batch !== 0 ||
                      rows.some((row) => row.distinct_id === null)
                    ) {
                      return;
                    }
                    appends += 1;
                    wrote += 1;
                    if (wrote > 36) {
                      return;
                    }
                    const key = prefix + String(wrote).padStart(3, "0");
                    yield* merge(`${key}a`, 1);
                    yield* merge(`${key}b`, 2);
                    sentRows.push(record(100 + wrote, `${key}a`));
                  }).pipe(
                    Effect.provideService(PgClient.PgClient, sql),
                    Effect.orDie,
                  ),
              };
              const beforeSwap = yield* hook(
                Effect.sync(() => {
                  if (swapAt < 0) {
                    swapAt = wrote;
                  }
                }),
              );
              const result = yield* compact(
                writer,
                { soft: ANY, chunkRows: 2 },
                { beforeSwap },
              );
              expect(result.kind).toBe("promoted");
              expect(swapAt).toBe(1);
              expect(appends).toBe(1);
              const state = yield* identityState(1);
              expect(state?.build?.base?.rows).toBe(3);
              const arrivals = visibleBuildRows.filter(
                (row) =>
                  row.build_id === state?.build?.id &&
                  row.distinct_id?.startsWith(`${prefix}0`) === true,
              );
              expect(arrivals.filter((row) => row.batch === 0)).toEqual([]);
              expect(arrivals.length).toBe(2);
              expect(state?.build?.batch).toBe(1);
              expect((state?.published ?? 0) > (captured ?? 0)).toBe(true);
              expect(state?.published).toBe(state?.head);
              yield* matchesOracle;
              expect((yield* publish(base))[0]).toBe("current");
              yield* matchesOracle;
            }),
          ),
        120_000,
      );
    }

    it.effect(
      "keeps a post-capture alias erased during the base write hidden until a build has it",
      () =>
        withCatalog((_catalog, base) =>
          Effect.gen(function* test() {
            const sql = yield* PgClient.PgClient;
            yield* seedMerged(4);
            sentRows.push(
              record(1, "a1"),
              record(2, "u1"),
              record(3, "a2"),
              record(4, "u3"),
              record(5, "a4"),
            );
            expect((yield* publish(base))[0]).toBe("published");
            yield* advance(base, "a1");
            let fired = false;
            const writer: BuildWriter = {
              ...base,
              append: (rows) =>
                Effect.gen(function* arrivals() {
                  yield* base.append(rows);
                  if (fired || rows[0]?.batch !== 0) {
                    return;
                  }
                  fired = true;
                  yield* merge("zz-late", 2);
                  sentRows.push(record(6, "zz-late"), record(7, "u2"));
                  yield* fence("zz-late");
                  yield* fence("u3");
                }).pipe(
                  Effect.provideService(PgClient.PgClient, sql),
                  Effect.orDie,
                ),
            };
            const hidden = [record(6, "zz-late").uuid, record(4, "u3").uuid];
            const check = Effect.gen(function* compare() {
              const uuids = yield* visible;
              for (const uuid of hidden) {
                expect(uuids).not.toContain(uuid);
              }
              expect(uuids).toContain(record(7, "u2").uuid);
              yield* matchesOracle;
            });
            const afterWrite = yield* hook(check);
            const result = yield* compact(
              writer,
              { soft: ANY, chunkRows: 2 },
              { afterWrite },
            );
            expect(result.kind).toBe("promoted");
            expect(fired).toBe(true);
            const state = yield* identityState(1);
            const late = visibleBuildRows.filter(
              (row) =>
                row.build_id === state?.build?.id &&
                row.distinct_id === "zz-late",
            );
            expect(late.filter((row) => row.batch === 0)).toEqual([]);
            expect(
              late.some(
                (row) => row.batch === 1 && row.cutoff_received_at !== null,
              ),
            ).toBe(true);
            expect(state?.published).toBe(state?.head);
            yield* check;
            yield* fence("a4");
            expect((yield* publish(base))[0]).toBe("published");
            yield* check;
            expect((yield* compact(base, { soft: ANY })).kind).toBe("promoted");
            const next = yield* identityState(1);
            expect(
              visibleBuildRows.some(
                (row) =>
                  row.build_id === next?.build?.id &&
                  row.distinct_id === "zz-late",
              ),
            ).toBe(true);
            expect(next?.published).toBe(next?.head);
            yield* check;
          }),
        ),
      120_000,
    );
  },
);
