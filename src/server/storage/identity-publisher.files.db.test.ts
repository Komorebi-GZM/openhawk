import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Result } from "effect";
import { parquetReadObjects } from "hyparquet";
import { icebergManifests } from "icebird";

import { adminLayer } from "../testing/admin-database.ts";
import type { localIdentityCatalog } from "../testing/identity-build.ts";
import { visibleBuildRows } from "../testing/identity-build.ts";
import {
  reset,
  inArchive,
  withLake,
  compact,
  collect,
  withCatalog,
  read,
  ROWS,
  matchesOracle,
  record,
  advance,
  rowsOfBuild,
  ANY,
  setup,
} from "../testing/identity-publisher-db.ts";
import { withFaults } from "../testing/identity-publisher-faults.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { readEvents } from "./basin-reader.ts";
import type { BuildWriter, IdentityBuildRow } from "./identity-build.ts";
import { buildKey } from "./identity-build.ts";
import { identityState } from "./identity-log.ts";
import {
  collectIdentityBuilds,
  publishIdentityBuild,
} from "./identity-publisher.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

const mixing = (writer: BuildWriter) => {
  let extra: readonly IdentityBuildRow[] = [];
  let into: string | undefined;
  const wrapped: BuildWriter = {
    ...writer,
    append: (rows) => {
      const first = rows[0];
      if (
        extra.length === 0 ||
        (first !== undefined &&
          buildKey(first.project_id, first.build_id) === into)
      ) {
        return writer.append(rows);
      }
      const copies = extra;
      extra = [];
      return writer.append([...rows, ...copies]);
    },
  };
  return {
    writer: wrapped,
    arm: (project: number, build: string) => {
      into = buildKey(project, build);
      const copies: IdentityBuildRow[] = [];
      for (const row of visibleBuildRows) {
        if (row.project_id === project && row.build_id === build) {
          copies.push({ ...row });
        }
      }
      extra = copies;
      expect(extra.length).toBeGreaterThan(0);
    },
    armed: () => extra.length > 0,
  };
};
const filePairs = (catalog: ReturnType<typeof localIdentityCatalog>) =>
  Effect.promise(async () => {
    const metadata = catalog.metadata();
    const manifests =
      metadata === undefined
        ? []
        : await icebergManifests({ metadata, resolver: catalog.resolver });
    const entries = manifests
      .flatMap((manifest) => manifest.entries)
      .filter((entry) => entry.status !== 2);
    return Promise.all(
      entries.map(async (entry) => {
        const objects = await parquetReadObjects({
          file: await catalog.resolver.reader(entry.data_file.file_path),
          columns: ["project_id", "build_id"],
        });
        return [
          ...new Set(
            objects.map(
              (object) =>
                `${String(object["project_id"])}/${String(object["build_id"])}`,
            ),
          ),
        ].toSorted();
      }),
    );
  });
const stateOf = (project: number, build: string | undefined) =>
  Effect.map(
    query<{ state: string }>(
      `select state from basin_identity_builds where project_id = ${String(project)} and build_id = '${build ?? ""}'`,
    ),
    (rows) => rows[0]?.state,
  );

layer(adminLayer, { excludeTestServices: true })(
  "identity publisher: mixed files",
  (it) => {
    for (const scoped of [true, false]) {
      it.effect(
        `${scoped ? "scoped" : "unscoped"} collection preserves a second project's live build under the same id`,
        () =>
          withCatalog((_catalog, writer) =>
            Effect.gen(function* test() {
              const old = yield* setup(writer);
              const id = old?.build?.id ?? "";
              yield* query(
                "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) select 2, 'protected' || i, now() from generate_series(1, 300) i",
              );
              sentRows.push({ ...record(6, "other"), project_id: 2 });
              expect(
                (yield* inArchive(
                  withLake((lake) =>
                    withFaults(
                      writer,
                      lake,
                      { claimAs: { projectId: 2, buildId: id } },
                      (faulty, seq) => publishIdentityBuild(2, faulty, seq),
                    ),
                  ),
                )).kind,
              ).toBe("published");
              const second = yield* identityState(2);
              expect(second?.build?.id).toBe(id);
              expect((yield* compact(writer, { soft: ANY })).kind).toBe(
                "promoted",
              );
              const before = yield* inArchive(readEvents(2, ROWS));
              const projectRows = (project: number) =>
                visibleBuildRows.filter(
                  (row) => row.project_id === project && row.build_id === id,
                ).length;
              const keep = projectRows(2);
              const gc = yield* collectIdentityBuilds(writer, {
                graceMs: 0,
                ...(scoped ? { projectId: 1 } : {}),
              });
              expect(gc.keys).toEqual([`1/${id}`]);
              expect(gc.rows).toBe(old?.build?.rows);
              expect(projectRows(1)).toBe(0);
              expect(projectRows(2)).toBe(keep);
              const sql = yield* PgClient.PgClient;
              const after = yield* withIssueArchive(
                Effect.result(
                  readEvents(2, ROWS).pipe(
                    Effect.provideService(PgClient.PgClient, sql),
                  ),
                ),
              );
              expect(Result.isSuccess(after)).toBe(true);
              if (Result.isSuccess(after)) {
                expect(after.success.rows).toEqual(before.rows);
              }
              expect(
                yield* query(
                  `select project_id::int as project, state from basin_identity_builds where build_id = '${id}' order by 1`,
                ),
              ).toEqual([
                { project: 1, state: "collected" },
                { project: 2, state: "active" },
              ]);
              yield* matchesOracle;
            }),
          ),
        120_000,
      );
    }
    it.effect(
      "collects through the production resolver, whose reader is async without a size",
      () =>
        withCatalog((catalog, writer) =>
          Effect.gen(function* test() {
            const old = yield* setup(writer);
            const path = [...catalog.files.keys()].find((key) =>
              key.endsWith(".parquet"),
            );
            expect(path).toBeDefined();
            expect(catalog.resolver.reader(path ?? "")).toBeInstanceOf(Promise);
            expect((yield* compact(writer, { soft: ANY })).kind).toBe(
              "promoted",
            );
            const gc = yield* collect(writer);
            expect(gc.keys).toEqual([`1/${old?.build?.id ?? ""}`]);
            expect(gc.files).toBeGreaterThan(0);
            expect(rowsOfBuild(old?.build?.id)).toBe(0);
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "keeps a file mixing a due build with the project's active build and marks neither collected",
      () =>
        withCatalog((catalog, raw) =>
          Effect.gen(function* test() {
            const mix = mixing(raw);
            const old = yield* setup(mix.writer);
            const oldId = old?.build?.id ?? "";
            mix.arm(1, oldId);
            expect((yield* compact(mix.writer, { soft: ANY })).kind).toBe(
              "promoted",
            );
            expect(mix.armed()).toBe(false);
            const active = (yield* identityState(1))?.build?.id ?? "";
            const mixed = [`1/${active}`, `1/${oldId}`].toSorted();
            expect(yield* filePairs(catalog)).toContainEqual(mixed);
            const before = yield* read(ROWS);
            const activeRows = rowsOfBuild(active);
            const gc = yield* collect(mix.writer);
            expect(gc.keys).toEqual([]);
            expect(gc.mixed).toEqual([`1/${oldId}`]);
            expect(gc.files).toBeGreaterThan(0);
            expect(yield* filePairs(catalog)).toContainEqual(mixed);
            expect(rowsOfBuild(active)).toBe(activeRows);
            expect(yield* stateOf(1, oldId)).toBe("retired");
            expect(yield* stateOf(1, active)).toBe("active");
            expect((yield* read(ROWS)).rows).toEqual(before.rows);
            yield* matchesOracle;
            expect((yield* collect(mix.writer)).keys).toEqual([]);
            expect(yield* stateOf(1, oldId)).toBe("retired");
            yield* matchesOracle;
          }),
        ),
      120_000,
    );

    it.effect(
      "keeps a file mixing one build id across two projects when only one pair is due",
      () =>
        withCatalog((catalog, raw) =>
          Effect.gen(function* test() {
            const mix = mixing(raw);
            const old = yield* setup(mix.writer);
            const id = old?.build?.id ?? "";
            expect((yield* compact(mix.writer, { soft: ANY })).kind).toBe(
              "promoted",
            );
            const active = (yield* identityState(1))?.build?.id;
            yield* query(
              "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) select 2, 'protected' || i, now() from generate_series(1, 300) i",
            );
            sentRows.push({ ...record(6, "other"), project_id: 2 });
            mix.arm(1, id);
            expect(
              (yield* inArchive(
                withLake((lake) =>
                  withFaults(
                    mix.writer,
                    lake,
                    { claimAs: { projectId: 2, buildId: id } },
                    (faulty, seq) => publishIdentityBuild(2, faulty, seq),
                  ),
                ),
              )).kind,
            ).toBe("published");
            expect(mix.armed()).toBe(false);
            expect((yield* identityState(2))?.build?.id).toBe(id);
            const mixed = [`1/${id}`, `2/${id}`];
            expect(yield* filePairs(catalog)).toContainEqual(mixed);
            const one = yield* read(ROWS);
            const two = yield* inArchive(readEvents(2, ROWS));
            const projectRows = (project: number) =>
              visibleBuildRows.filter(
                (row) => row.project_id === project && row.build_id === id,
              ).length;
            const keep = projectRows(2);
            for (const scoped of [true, false]) {
              const gc = yield* collectIdentityBuilds(mix.writer, {
                graceMs: 0,
                ...(scoped ? { projectId: 1 } : {}),
              });
              expect(gc.keys).toEqual([]);
              expect(gc.mixed).toEqual([`1/${id}`]);
              expect(yield* filePairs(catalog)).toContainEqual(mixed);
              expect(projectRows(2)).toBe(keep);
              expect(
                yield* query(
                  `select project_id::int as project, state from basin_identity_builds where build_id = '${id}' order by 1`,
                ),
              ).toEqual([
                { project: 1, state: "retired" },
                { project: 2, state: "active" },
              ]);
              expect(yield* stateOf(1, active)).toBe("active");
              expect((yield* read(ROWS)).rows).toEqual(one.rows);
              expect((yield* inArchive(readEvents(2, ROWS))).rows).toEqual(
                two.rows,
              );
              yield* matchesOracle;
            }
          }),
        ),
      120_000,
    );

    it.effect(
      "drops a mixed file once every pair in it is due and marks them all collected",
      () =>
        withCatalog((catalog, raw) =>
          Effect.gen(function* test() {
            const mix = mixing(raw);
            const first = (yield* setup(mix.writer))?.build?.id ?? "";
            mix.arm(1, first);
            expect((yield* compact(mix.writer, { soft: ANY })).kind).toBe(
              "promoted",
            );
            expect(mix.armed()).toBe(false);
            const second = (yield* identityState(1))?.build?.id ?? "";
            const mixed = [`1/${first}`, `1/${second}`].toSorted();
            expect(yield* filePairs(catalog)).toContainEqual(mixed);
            expect((yield* collect(mix.writer)).keys).toEqual([]);
            expect(yield* filePairs(catalog)).toContainEqual(mixed);
            yield* advance(mix.writer, "a7");
            expect((yield* compact(mix.writer, { soft: ANY })).kind).toBe(
              "promoted",
            );
            const third = (yield* identityState(1))?.build?.id ?? "";
            const before = yield* read(ROWS);
            const gc = yield* collect(mix.writer);
            expect([...gc.keys].toSorted()).toEqual(mixed);
            expect(gc.mixed).toEqual([]);
            const left = yield* filePairs(catalog);
            expect(left).not.toContainEqual(mixed);
            expect(left.flat().every((pair) => pair === `1/${third}`)).toBe(
              true,
            );
            expect(rowsOfBuild(first)).toBe(0);
            expect(rowsOfBuild(second)).toBe(0);
            expect(yield* stateOf(1, first)).toBe("collected");
            expect(yield* stateOf(1, second)).toBe("collected");
            expect(yield* stateOf(1, third)).toBe("active");
            expect((yield* read(ROWS)).rows).toEqual(before.rows);
            yield* matchesOracle;
          }),
        ),
      120_000,
    );
  },
);
