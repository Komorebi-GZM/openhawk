import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Cause, Effect, Result } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import {
  reset,
  tryInArchive,
  withLake,
  publish,
  compact,
  collect,
  withCatalog,
  matchesOracle,
  buildMatchesPg,
  fence,
  candidateRow,
  rowsOfBuild,
  once,
  hook,
  ANY,
  setup,
} from "../testing/identity-publisher-db.ts";
import { crashOf } from "../testing/identity-publisher-faults.ts";
import { query } from "../testing/persons-fixture.ts";
import type { BuildWriter } from "./identity-build.ts";
import { failureText } from "./identity-failures.ts";
import { LEASE_MAX_MS, readPointer } from "./identity-publisher-pointer.ts";
import {
  collectIdentityBuilds,
  compactIdentityBuild,
} from "./identity-publisher.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })(
  "identity publisher: GC",
  (it) => {
    it.effect(
      "never collects the active build, a candidate, or a build inside its grace",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            const before = yield* setup(writer);
            const crashed = yield* crashOf(
              compact(
                writer,
                { soft: ANY, workerMs: 0 },
                { crashAt: "base-verify" },
              ),
            );
            expect(crashed).toBe("base-verify");
            const candidate = (yield* candidateRow)[0]?.build_id;
            expect(candidate).toBeDefined();
            yield* query(
              `insert into basin_identity_builds (project_id, build_id, state, retired_at)
             values (1, '${String(before?.build?.id)}', 'retired', now() - interval '1 day')
             on conflict (project_id, build_id) do update set state = 'retired', retired_at = excluded.retired_at`,
            );
            yield* query(
              `update basin_identity_builds set state = 'retired', retired_at = now() - interval '1 day' where build_id = '${String(candidate)}'`,
            );
            expect((yield* collect(writer)).builds).toEqual([]);
            expect(rowsOfBuild(before?.build?.id)).toBeGreaterThan(0);
            expect(rowsOfBuild(candidate)).toBeGreaterThan(0);
            yield* matchesOracle;
            yield* query(
              `update basin_identity_builds set state = 'candidate', retired_at = null where build_id = '${String(candidate)}'`,
            );
            expect((yield* compact(writer, { soft: ANY })).kind).toBe(
              "promoted",
            );
            expect((yield* collectIdentityBuilds(writer)).builds).toEqual([]);
            expect((yield* collect(writer)).builds).toEqual([
              before?.build?.id,
            ]);
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "never swaps a build into a project being deleted",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            const before = yield* setup(writer);
            const beforeSwap = yield* hook(
              once(
                query(
                  "update projects set deleting_at = now() where id = 1",
                ).pipe(Effect.asVoid),
              ),
            );
            const result = yield* compact(
              writer,
              { soft: ANY },
              { beforeSwap },
            );
            expect(result.kind).toBe("gone");
            const [state] = yield* query<{ build_id: string }>(
              "select build_id from basin_identity_state where project_id = 1",
            );
            expect(state?.build_id).toBe(before?.build?.id);
          }),
        ),
      120_000,
    );

    it.effect(
      "stops writing a base when another compactor took the candidate over",
      () =>
        withCatalog((_catalog, base) =>
          Effect.gen(function* test() {
            yield* setup(base);
            const sql = yield* PgClient.PgClient;
            let appends = 0;
            let afterTakeover = 0;
            let taken = false;
            const writer: BuildWriter = {
              ...base,
              append: (rows) =>
                Effect.gen(function* append() {
                  appends += 1;
                  if (taken) {
                    afterTakeover += 1;
                  }
                  yield* base.append(rows);
                  if (!taken && rows.some((row) => row.batch === 0)) {
                    taken = true;
                    yield* sql`update basin_identity_candidates set worker = 'other',
                    worker_until = now() + interval '1 hour' where project_id = 1`.pipe(
                      Effect.orDie,
                    );
                  }
                }),
            };
            const result = yield* tryInArchive(
              withLake((lake) =>
                compactIdentityBuild(1, writer, lake, {
                  soft: ANY,
                  chunkRows: 100,
                }),
              ),
            );
            expect(
              Result.isFailure(result)
                ? failureText(Cause.fail(result.failure))
                : result.success,
            ).toBe(`Error: ${String((yield* candidateRow)[0]?.build_id)}`);
            expect(appends).toBe(1);
            expect(afterTakeover).toBe(0);
            yield* matchesOracle;
            yield* query(
              "update basin_identity_candidates set worker_until = now() - interval '1 second' where project_id = 1",
            );
            const kinds: string[] = [];
            for (
              let round = 0;
              round < 3 && !kinds.includes("promoted");
              round += 1
            ) {
              kinds.push((yield* compact(base, { soft: ANY })).kind);
            }
            expect(kinds).toContain("promoted");
            yield* buildMatchesPg;
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "caps the publish lease at LEASE_MAX_MS after it was first taken",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* setup(writer);
            for (const [ageMs, leased] of [
              [60_000, true],
              [LEASE_MAX_MS + 60_000, false],
            ] as const) {
              const crashed = yield* crashOf(
                compact(
                  writer,
                  { soft: ANY, workerMs: 0 },
                  { crashAt: "swap" },
                ),
              );
              expect(crashed).toBe("swap");
              yield* query(
                `update basin_identity_candidates set losses = 3,
                lease_from = now() - interval '${String(ageMs)} milliseconds',
                lease_until = now() + interval '1 hour' where project_id = 1`,
              );
              let seen: boolean | undefined;
              const beforeSwap = yield* hook(
                once(
                  Effect.gen(function* look() {
                    seen = (yield* readPointer(1))?.leased;
                  }),
                ),
              );
              expect(
                (yield* compact(writer, { soft: ANY }, { beforeSwap })).kind,
              ).toBe("promoted");
              expect(seen, String(ageMs)).toBe(leased);
              yield* fence(`a${String(70 + ageMs / 60_000)}`);
              expect((yield* publish(writer))[0]).toBe("published");
              yield* matchesOracle;
            }
          }),
        ),
      120_000,
    );

    it.effect(
      "scopes GC to one project when asked",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            const before = yield* setup(writer);
            expect((yield* compact(writer, { soft: ANY })).kind).toBe(
              "promoted",
            );
            yield* query(
              "insert into basin_identity_builds (project_id, build_id, state, retired_at) values (2, '00000000-0000-4000-a000-0000000000ff', 'retired', now() - interval '1 day')",
            );
            const one = yield* collectIdentityBuilds(writer, {
              graceMs: 0,
              projectId: 1,
            });
            expect(one.builds).toEqual([before?.build?.id]);
            expect(
              yield* query(
                "select build_id from basin_identity_builds where project_id = 2 and state = 'retired'",
              ),
            ).toHaveLength(1);
            yield* matchesOracle;
          }),
        ),
      120_000,
    );
  },
);
