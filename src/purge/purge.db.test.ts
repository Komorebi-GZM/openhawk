import { expect } from "@effect/vitest";
import { Effect, Exit, Layer, Schema } from "effect";

import { LakeScope } from "../lake-scope/lake-scope.ts";
import { sentinelRow } from "../server/storage/identity-build.ts";
import type {
  BuildWriter,
  CollectResult,
} from "../server/storage/identity-build.ts";
import { publishIdentityBuild } from "../server/storage/identity-publisher.ts";
import { purgeDeletedProjects } from "../server/storage/project-purge.ts";
import {
  bucketReplayStore,
  ReplayStore,
} from "../server/storage/replay-store.ts";
import {
  bucketSymbolStore,
  indexKey,
  SymbolStore,
  symbolSetKey,
} from "../server/storage/symbol-store.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { block } from "../server/testing/fold-records.ts";
import {
  localIdentityCatalog,
  resetIdentityBuilds,
  visibleBuildRows,
} from "../server/testing/identity-build.ts";
import {
  capture,
  eraseEvents,
  publisher,
  readLake,
  startWithMergedPeople,
  withWriter,
} from "../server/testing/identity-lake.ts";
import { logged } from "../server/testing/logs.ts";
import { memoryBucket } from "../server/testing/memory-bucket.ts";
import { addProject } from "../server/testing/projects.ts";
import { PROJECT_TABLES, Purge } from "./purge.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const uuid = (project: number, index: number) =>
  `0193f6d2-7c1e-7000-8000-0000000${project}${String(index).padStart(4, "0")}`;

const stores = () => {
  const replays = memoryBucket();
  const symbols = memoryBucket();
  const dropped: string[] = [];
  const writer: BuildWriter = {
    append: () => Effect.void,
    collect: (keys) =>
      Effect.sync(() => {
        dropped.push(...keys);
        const result: CollectResult = {
          files: keys.size,
          rows: keys.size,
          collected: [...keys],
          mixed: [],
        };
        return result;
      }),
  };
  return {
    replays,
    symbols,
    dropped,
    purge: (rowsPerBatch: number, batchesPerRun: number, using = writer) =>
      purgeDeletedProjects(
        { rowsPerBatch, batchesPerRun, identityGraceMs: 0 },
        Effect.succeed(using),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ReplayStore, bucketReplayStore(replays)),
            Layer.succeed(SymbolStore, bucketSymbolStore(symbols)),
          ),
        ),
      ),
    objects: (project: number) =>
      [...replays.objects.keys(), ...symbols.objects.keys()].filter((key) =>
        key.startsWith(`p/${project}/`),
      ).length,
  };
};

const at = ago(HOUR_MS);

const fill = (project: number, held: ReturnType<typeof stores>) =>
  Effect.gen(function* () {
    const symbolKey = symbolSetKey(project, uuid(project, 1));
    for (const statement of [
      `insert into dashboards (project_id, name) values (${project}, 'd')`,
      `insert into insights (project_id, short_id, query) values (${project}, 'i${project}', '{}')`,
      `insert into dashboard_tiles (project_id, dashboard_id, insight_id) select ${project}, min(d.id), min(i.id) from dashboards d join insights i on i.project_id = d.project_id where d.project_id = ${project}`,
      `insert into error_issues (project_id, fingerprint, first_seen, last_seen) values (${project}, 'f', '${at}', '${at}')`,
      `insert into error_tracking_releases (id, project_id, hash_id, version, project) values ('${uuid(project, 2)}', ${project}, 'h${project}', '1', 'app')`,
      `insert into error_tracking_symbol_sets (project_id, ref, release_id, storage_key) values (${project}, 'r1', '${uuid(project, 2)}', '${symbolKey}')`,
      `insert into basin_hidden_receipts (project_id, uuid, event, hide_after) values (${project}, '${uuid(project, 3)}', 'e', '${at}')`,
      `insert into basin_receipts (project_id, uuid, event, utc_day, received_at, slot) values (${project}, '${uuid(project, 4)}', 'e', 0, '${at}', 0)`,
      `insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (${project}, 'gone', '${at}')`,
      `insert into event_deletions (project_id, person_id, created_at) values (${project}, '${uuid(project, 6)}', '${at}')`,
      `insert into basin_fold_quarantine (project_id, next, rows, error) values (${project}, '{}', 1, 'refused')`,
      `insert into basin_lanes (project_id, state) values (${project}, '{}')`,
      `insert into event_counts (project_id, hour, event, count) values (${project}, '${at}', 'e', 1)`,
      `insert into group_type_mappings (project_id, group_type_index, group_type, created_at) values (${project}, 0, 'company', '${at}')`,
      `insert into group_type_reassignments (project_id, group_type_index, from_type, to_type, reassigned_at) values (${project}, 0, 'team', 'company', '${at}')`,
      `insert into groups (project_id, group_type_index, group_key, created_at) values (${project}, 0, 'acme', '${at}')`,
      `insert into basin_identity_state (project_id) values (${project}) on conflict do nothing`,
      `insert into basin_identity_outbox (project_id, distinct_id, seq) values (${project}, 'gone', 1) on conflict do nothing`,
      `insert into basin_identity_pins (project_id, pin_id, build_id, expires_at) values (${project}, 'pin', 'b', '${ago(-HOUR_MS)}')`,
      `insert into basin_identity_candidates (project_id, build_id, capture) values (${project}, 'c', 0)`,
      `insert into basin_identity_builds (project_id, build_id, state) values (${project}, 'b', 'active'), (${project}, 'c', 'candidate')`,
      `insert into query_slots (project_id, lane, slot, holder, expires_at) values (${project}, 'app', 0, '${uuid(project, 5)}', '${at}')`,
      `insert into replay_erasures (project_id, session_id) values (${project}, 'erased')`,
      `insert into project_arrivals (project_id, events_first_at) values (${project}, '${at}')`,
      `insert into property_types (project_id, name, type, first_received_at) values (${project}, 'price', 'Numeric', '${at}')`,
    ]) {
      yield* portableSql(statement);
    }
    for (const key of [symbolKey, indexKey(symbolKey)]) {
      held.symbols.objects.set(key, "symbols");
    }
    held.replays.objects.set(
      `p/${project}/s/live/1765108800000-1765108800000-${uuid(project, 1)}-${"a".repeat(64)}.10.jsonl.gz`,
      "block",
    );
  });

const Count = Schema.Struct({ count: Schema.Finite });
const countOf = (table: string, project: number) =>
  Effect.map(
    portableSql(
      `select cast(count(*) as integer) as count from ${table} where project_id = ${project}`,
    ),
    ([row]) => Schema.decodeUnknownSync(Count)(row).count,
  );

const emptyTables = (project: number) =>
  Effect.filter(PROJECT_TABLES, (table) =>
    Effect.map(countOf(table, project), (count) => count === 0),
  );

const markDeleted = (id: number) =>
  portableSql(`update projects set deleting_at = '${at}' where id = ${id}`);

const CAPTURED = new Set<string>([
  "person_distinct_ids",
  "persons",
  "session_recording_blocks",
  "session_recordings",
]);

onEachDatabase("Purge", (it) => {
  it.effect(
    "removes one deleted project a few rows at a time, never serving what is left",
    () =>
      Effect.gen(function* () {
        const held = stores();
        const scope = yield* LakeScope;
        yield* startWithMergedPeople;
        yield* capture([block(5000, "live", "u1", at)]);
        yield* addProject("phc_b");
        yield* portableSql("delete from basin_receipts");
        yield* portableSql("delete from basin_identity_state");
        yield* portableSql("delete from basin_identity_outbox");
        yield* portableSql("delete from project_arrivals");
        yield* fill(1, held);
        yield* fill(2, held);
        expect(yield* emptyTables(1)).toEqual([]);
        expect(yield* emptyTables(2)).toEqual(
          PROJECT_TABLES.filter((table) => CAPTURED.has(table)),
        );
        yield* markDeleted(1);
        let runs = 0;
        let removed = 0;
        while (removed === 0 && runs < 400) {
          runs += 1;
          removed = (yield* held.purge(20, 1)).projects;
          expect(yield* scope.policy(1)).toEqual([]);
          expect(yield* scope.fences(1, 10)).toEqual([]);
        }
        expect(runs).toBeGreaterThan(PROJECT_TABLES.length);
        expect(yield* emptyTables(1)).toEqual([...PROJECT_TABLES]);
        expect(held.objects(1)).toBe(0);
        expect(held.dropped.toSorted()).toEqual(["1/b", "1/c"]);
        expect(yield* countOf("basin_retention", 1)).toBe(1);
        expect(yield* (yield* Purge).projects).toEqual([2]);
        expect(yield* emptyTables(2)).toEqual(
          PROJECT_TABLES.filter((table) => CAPTURED.has(table)),
        );
        expect(held.objects(2)).toBe(3);
      }),
    60_000,
  );

  it.effect("looks at an emptied table only once more before finishing", () =>
    Effect.gen(function* () {
      const held = stores();
      const purge = yield* Purge;
      yield* addProject("phc_a");
      yield* fill(1, held);
      yield* markDeleted(1);
      let deletes = 0;
      const { projects } = yield* held.purge(1, 100).pipe(
        Effect.provideService(Purge, {
          ...purge,
          deleteRows: (...args) => {
            deletes += 1;
            return purge.deleteRows(...args);
          },
        }),
      );
      expect(projects).toBe(1);
      expect(deletes).toBeLessThan(4 * PROJECT_TABLES.length);
    }),
  );

  it.effect(
    "finishes a purge that died after any of its writes",
    () =>
      Effect.gen(function* () {
        const held = stores();
        const purge = yield* Purge;
        const died = Effect.die(new Error("cut"));
        const cuts: readonly Partial<Purge["Service"]>[] = [
          {
            forgetSymbolSets: () => died,
          },
          {
            deleteRows: (...args) =>
              Effect.andThen(purge.deleteRows(...args), died),
          },
          {
            retireIdentity: (id) =>
              Effect.andThen(purge.retireIdentity(id), died),
          },
          {
            removeProject: () => died,
          },
        ];
        yield* addProject("phc_a");
        yield* fill(1, held);
        yield* markDeleted(1);
        for (const cut of cuts) {
          const run = yield* Effect.exit(
            held
              .purge(100, 100)
              .pipe(Effect.provideService(Purge, { ...purge, ...cut })),
          );
          expect(Exit.isFailure(run)).toBe(true);
          expect(yield* purge.projects).toEqual([1]);
        }
        expect((yield* held.purge(100, 100)).projects).toBe(1);
        expect(yield* purge.projects).toEqual([]);
        expect(yield* emptyTables(1)).toEqual([...PROJECT_TABLES]);
        expect(held.objects(1)).toBe(0);
      }),
    60_000,
  );

  it.effect(
    "defers only the project whose identity table can't be read, and says why",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          resetIdentityBuilds();
          const catalog = localIdentityCatalog();
          catalog.install();
          return catalog;
        }),
        (catalog) =>
          logged((lines) =>
            Effect.gen(function* () {
              const held = stores();
              const writer = yield* catalog.writer();
              for (const id of [1, 2, 3]) {
                yield* addProject(`phc_${id}`);
                yield* fill(id, held);
                yield* writer.append([sentinelRow(id, "b", 0)]);
              }
              yield* markDeleted(2);
              yield* markDeleted(3);
              const kept = yield* emptyTables(1);
              const summary = yield* held.purge(100, 100, {
                ...writer,
                collect: (keys) => {
                  catalog.amend({
                    "format-version": keys.has("2/b") ? 1 : 2,
                  });
                  return writer.collect(keys);
                },
              });
              expect(summary.projects).toBe(1);
              expect(yield* (yield* Purge).projects).toEqual([1, 2]);
              expect(yield* emptyTables(1)).toEqual(kept);
              expect(held.objects(1)).toBe(3);
              expect(yield* countOf("basin_identity_builds", 2)).toBe(2);
              expect(
                new Set(visibleBuildRows.map((row) => row.project_id)),
              ).toEqual(new Set([1, 2]));
              expect(lines).toHaveLength(1);
              expect(lines[0]).toContain('"projectId":2');
              expect(lines[0]).toContain("format version not supported");
            }),
          ),
        (catalog) =>
          Effect.sync(() => {
            catalog.uninstall();
          }),
      ),
    60_000,
  );

  it.effect.each(["replays", "symbols"] as const)(
    "says why it deferred a project whose %s can't be deleted",
    (kind) =>
      logged((lines) =>
        Effect.gen(function* () {
          const held = stores();
          yield* addProject("phc_a");
          yield* fill(1, held);
          yield* markDeleted(1);
          held[kind].control.failing = true;
          expect((yield* held.purge(100, 100)).projects).toBe(0);
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain('"projectId":1');
          expect(lines[0]).toContain("bucket unavailable");
        }),
      ),
  );

  it.effect("refuses lake queries as soon as the project is marked", () =>
    withWriter((writer) =>
      Effect.gen(function* () {
        const held = stores();
        yield* startWithMergedPeople;
        yield* eraseEvents("a1");
        yield* publisher((seq) => publishIdentityBuild(1, writer, seq));
        const read = readLake("SELECT distinct_id FROM events");
        expect((yield* read).rows.length).toBeGreaterThan(0);
        yield* markDeleted(1);
        let removed = 0;
        for (let run = 0; removed === 0 && run < 100; run += 1) {
          expect(Exit.isFailure(yield* Effect.exit(read))).toBe(true);
          removed = (yield* held.purge(100, 1)).projects;
        }
        expect(removed).toBe(1);
        expect(Exit.isFailure(yield* Effect.exit(read))).toBe(true);
      }),
    ),
  );

  it.effect("leaves a project alone until its last writes have landed", () =>
    Effect.gen(function* () {
      const held = stores();
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* fill(1, held);
      yield* portableSql(
        `update projects set deleting_at = '${ago(60_000)}' where id = 1`,
      );
      expect(yield* held.purge(100, 100)).toEqual({
        projects: 0,
        rows: 0,
        objects: 0,
      });
      yield* portableSql(
        `update projects set deleting_at = '${ago(136_000)}' where id = 1`,
      );
      expect((yield* held.purge(100, 100)).projects).toBe(1);
      expect(yield* (yield* Purge).projects).toEqual([2]);
    }),
  );

  it.effect("expires unused symbol sets only once their files are gone", () =>
    Effect.gen(function* () {
      const purge = yield* Purge;
      yield* addProject("phc_a");
      const set = (ref: string, used: number | null, created: number) =>
        portableSql(
          `insert into error_tracking_symbol_sets (project_id, ref, storage_key, pending_key, last_used, created_at)
            values (1, '${ref}', 'k-${ref}', ${ref === "old" ? "'p-old'" : "null"},
              ${used === null ? "null" : `'${ago(used * DAY_MS)}'`},
              '${ago(created * DAY_MS)}')`,
        );
      yield* set("old", 31, 100);
      yield* set("never", null, 31);
      yield* set("used", 1, 100);
      yield* set("new", null, 29);
      const before = ago(30 * DAY_MS);
      const left = Effect.map(purge.symbolSets(1, 10), (sets) =>
        sets.map(({ storageKey }) => storageKey).toSorted(),
      );
      const failed = purge.expireSymbolSets(before, 10, () =>
        Effect.fail("R2 is down"),
      );
      expect(yield* Effect.flip(failed)).toBe("R2 is down");
      expect(yield* left).toHaveLength(4);
      const removed: string[] = [];
      const expire = purge.expireSymbolSets(before, 1, (keys) =>
        Effect.sync(() => {
          removed.push(...keys);
        }),
      );
      expect([yield* expire, yield* expire, yield* expire]).toEqual([1, 1, 0]);
      expect(removed.toSorted()).toEqual(["k-never", "k-old", "p-old"]);
      expect(yield* left).toEqual(["k-new", "k-used"]);
    }),
  );
});
