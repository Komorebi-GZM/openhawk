import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";

import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream } from "../testing/projected-stream.ts";
import type { BuildWriter, CollectResult } from "./identity-build.ts";
import { purgeEvent as event } from "./project-purge.fixtures.ts";
import { purgeDeletedProjects } from "./project-purge.ts";
import { ReplayStore, bucketReplayStore } from "./replay-store.ts";
import {
  SymbolStore,
  bucketSymbolStore,
  indexKey,
  symbolSetKey,
} from "./symbol-store.ts";

const bucket = memoryBucket();
const symbolBucket = memoryBucket();
const replays = Layer.succeed(ReplayStore, bucketReplayStore(bucket));
const services = Layer.mergeAll(
  ProjectedStream.pipe(
    Layer.provide(WebCryptoLayer),
    Layer.provide(Layer.merge(adminLayer, replays)),
  ),
  replays,
  Layer.succeed(SymbolStore, bucketSymbolStore(symbolBucket)),
  adminLayer,
);

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const fill = (projectId: number, token: string) =>
  Effect.gen(function* fillProject() {
    yield* Effect.flatMap(EventSink, (sink) =>
      sink.write(
        [
          event(token, "$identify", { $set: { plan: "pro" } }),
          event(token, "$groupidentify", {
            $group_type: "company",
            $group_key: "acme",
            $group_set: { name: "Acme" },
          }),
          event(token, "$snapshot", {
            $session_id: `s-${projectId}`,
            $snapshot_data: [{ type: 3, timestamp: 1_765_108_800_000 }],
          }),
          event(token, "$exception", {
            $exception_list: [{ type: "Error", value: "boom" }],
          }),
        ],
        { replay: true },
      ),
    );
    yield* query(
      `insert into replay_erasures (project_id, session_id) values (${projectId}, 'erased')`,
    );
    yield* query(
      `with deletion as (insert into event_deletions (project_id, person_id, created_at) values (${projectId}, gen_random_uuid(), now())) insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (${projectId}, 'retired', now())`,
    );
    yield* query(
      `with lane as (insert into basin_lanes (project_id, state) values (${projectId}, '{}')) insert into basin_fold_quarantine (project_id, next, rows, error) values (${projectId}, '{}', 1, 'refused')`,
    );
    yield* query(
      `insert into group_type_reassignments (project_id, group_type_index, from_type, to_type, reassigned_at)
        values (${projectId}, 0, 'team', 'company', now())`,
    );
    yield* query(
      `with counted as (insert into event_counts (project_id, hour, event, count) values (${projectId}, '2026-12-07T11:00:00Z', '$identify', 1)) insert into property_types (project_id, name, type, first_received_at) values (${projectId}, 'price', 'Numeric', now())`,
    );
    yield* query(
      `insert into basin_retention (project_id,expired_before) values (${projectId},now()-interval '1 year')`,
    );
    yield* query(
      `insert into basin_identity_candidates (project_id, build_id, capture) values (${projectId}, 'c-${projectId}', 0)`,
    );
    yield* query(
      `insert into basin_identity_builds (project_id, build_id, state, retired_at) values (${projectId}, 'b-${projectId}', 'retired', now())`,
    );
    yield* query(
      `insert into basin_identity_pins (project_id, pin_id, build_id, expires_at) values (${projectId}, 'pin-${projectId}', 'b-${projectId}', now())`,
    );
    yield* query(
      `insert into query_slots (project_id, lane, slot, holder, expires_at) values (${projectId}, 'app', 0, gen_random_uuid(), now())
        on conflict do nothing`,
    );
    yield* query(
      `insert into error_tracking_releases (project_id, hash_id, version, project)
        values (${projectId}, 'h-${projectId}', '1.0.0', 'app')`,
    );
    const key = symbolSetKey(
      projectId,
      `0193f6d2-7c1e-7000-8000-00000000000${projectId}`,
    );
    yield* query(
      `insert into error_tracking_symbol_sets (project_id, ref, storage_key, content_hash)
        values (${projectId}, 'ref-${projectId}', '${key}', 'hash')`,
    );
    yield* query(
      `with dashboard as (
        insert into dashboards (project_id, name) values (${projectId}, 'd')
        returning id
      ), insight as (
        insert into insights (project_id, short_id, query)
        values (${projectId}, 'i-${projectId}', '{}') returning id
      )
      insert into dashboard_tiles (project_id, dashboard_id, insight_id)
      select ${projectId}, dashboard.id, insight.id from dashboard, insight`,
    );
    yield* symbolBucket.put(key, "symbol set");
    yield* symbolBucket.put(indexKey(key), "{}");
  });

const projectTables = Effect.map(
  query<{ readonly table: string }>(`
    select table_name as table from information_schema.columns
    where table_schema = 'public' and column_name = 'project_id'
      and table_name <> 'projects'
    order by table_name
  `),
  (rows) => rows.map((row) => row.table),
);

const rowsOf = (projectId: number) =>
  Effect.gen(function* countRows() {
    const counts: Record<string, number> = {};
    for (const table of yield* projectTables) {
      const [row] = yield* query<{ readonly count: number }>(
        `select count(*)::int as count from ${table} where project_id = ${projectId}`,
      );
      counts[table] = row?.count ?? 0;
    }
    return counts;
  });

const objectsOf = (projectId: number) =>
  [...bucket.objects.keys(), ...symbolBucket.objects.keys()].filter((key) =>
    key.startsWith(`p/${projectId}/`),
  ).length;

const AGED_DELETE =
  "update projects set deleting_at = now() - interval '1 hour' where id = 2";

let droppedBuilds: string[] = [];
const identityWriter: BuildWriter = {
  append: () => Effect.void,
  collect: (keys) =>
    Effect.sync(() => {
      droppedBuilds.push(...keys);
      const result: CollectResult = {
        files: keys.size,
        rows: keys.size,
        collected: [...keys],
        mixed: [],
      };
      return result;
    }),
};

const purgeWithIdentity = (
  limits: {
    readonly rowsPerBatch: number;
    readonly batchesPerRun: number;
    readonly identityGraceMs?: number;
  } = { rowsPerBatch: 5000, batchesPerRun: 100 },
) =>
  purgeDeletedProjects(
    { identityGraceMs: 0, ...limits },
    Effect.succeed(identityWriter),
  );

const buildsOf = (projectId: number) =>
  query<{ readonly build: string; readonly state: string }>(
    `select build_id as build, state from basin_identity_builds where project_id = ${projectId} order by build_id`,
  );

beforeEach(() =>
  Effect.gen(function* reset() {
    droppedBuilds = [];
    bucket.objects.clear();
    symbolBucket.objects.clear();
    yield* query(
      "truncate basin_retention, basin_erasure, basin_fold_quarantine, basin_lanes, basin_receipts, person_distinct_ids, persons, session_recordings, session_recording_blocks, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, settings) values ('phc_keep', 'keep', '{\"session_recording_opt_in\":true}'), ('phc_gone', 'gone', '{\"session_recording_opt_in\":true}')",
    );
    yield* query(
      "insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('olive', '{2}', 'personal', 'h')",
    );
    yield* fill(1, "phc_keep");
    yield* fill(2, "phc_gone");
  }).pipe(Effect.provide(services)),
);

layer(services, { excludeTestServices: true })("ProjectPurge", (it) => {
  it.effect(
    "removes only the deleted project’s data and retains its deletion fence",
    () =>
      Effect.gen(function* test() {
        yield* query(
          `insert into basin_receipts (project_id, uuid, event, utc_day, received_at, slot)
           select id, gen_random_uuid(), 'older', 0, now(), 1 - current_slot
           from projects cross join (select current_slot from basin_receipt_window) active`,
        );
        yield* query(
          `insert into basin_hidden_receipts (project_id, uuid, event, hide_after)
           select id, gen_random_uuid(), 'erased', now() from projects`,
        );
        const kept = yield* rowsOf(1);
        const held = yield* rowsOf(2);
        const tablesLeftUntested = Object.entries(held).filter(
          ([, count]) => count === 0,
        );
        expect(tablesLeftUntested).toEqual([]);
        expect(objectsOf(2)).toBeGreaterThan(0);
        yield* query(AGED_DELETE);
        const summary = yield* purgeWithIdentity({
          rowsPerBatch: 1,
          batchesPerRun: 1000,
        });
        expect(summary.projects).toBe(1);
        expect(droppedBuilds).toEqual(["2/b-2"]);
        expect(
          Object.entries(yield* rowsOf(2)).filter(([, count]) => count > 0),
        ).toEqual([["basin_retention", 1]]);
        expect(
          yield* query(
            "select project_id::int as id from basin_retention where deleted_at is not null",
          ),
        ).toEqual([{ id: 2 }]);
        expect(objectsOf(2)).toBe(0);
        expect(
          yield* query("select id::int as id from projects order by id"),
        ).toEqual([{ id: 1 }]);
        expect(yield* query("select name from api_keys")).toEqual([
          { name: "personal" },
        ]);
        expect(yield* rowsOf(1)).toEqual(kept);
        expect(objectsOf(1)).toBeGreaterThan(0);
      }),
  );

  it.effect("stops at its batch budget and carries on in the next run", () =>
    Effect.gen(function* test() {
      yield* query(AGED_DELETE);
      const first = yield* purgeWithIdentity({
        rowsPerBatch: 1,
        batchesPerRun: 2,
      });
      expect(first.projects).toBe(0);
      expect(yield* query("select id from projects where id = 2")).toHaveLength(
        1,
      );
      let runs = 0;
      let done = 0;
      while (done === 0 && runs < 100) {
        done = (yield* purgeWithIdentity({
          rowsPerBatch: 1,
          batchesPerRun: 2,
        })).projects;
        runs += 1;
      }
      expect(done).toBe(1);
    }),
  );

  it.effect(
    "deletes a batch of more than 500 symbol sets in R2 calls of at most 1000 keys",
    () =>
      Effect.gen(function* test() {
        const keys = Array.from({ length: 600 }, (_item, index) =>
          symbolSetKey(2, `many-${index}`),
        );
        yield* query(
          `insert into error_tracking_symbol_sets (project_id, ref, storage_key)
            select 2, 'many-' || key, key from unnest(array[${keys.map((key) => `'${key}'`).join(", ")}]) as key`,
        );
        for (const key of keys) {
          symbolBucket.objects.set(key, "symbol set");
          symbolBucket.objects.set(indexKey(key), "{}");
        }
        symbolBucket.calls.deletes.length = 0;
        yield* query(AGED_DELETE);
        const summary = yield* purgeWithIdentity({
          rowsPerBatch: 5000,
          batchesPerRun: 1000,
        });
        expect(summary.projects).toBe(1);
        expect(symbolBucket.calls.deletes).toEqual([1000, 202]);
        expect(objectsOf(2)).toBe(0);
        expect(objectsOf(1)).toBeGreaterThan(0);
      }),
  );

  it.effect("leaves rows in tables OpenHawk doesn't own alone", () =>
    Effect.acquireUseRelease(
      query("create table unrelated_reports (project_id int)"),
      () =>
        Effect.gen(function* test() {
          yield* query("insert into unrelated_reports values (2)");
          yield* query(AGED_DELETE);
          const summary = yield* purgeWithIdentity({
            rowsPerBatch: 5000,
            batchesPerRun: 1000,
          });
          expect(summary.projects).toBe(1);
          expect(
            yield* query("select project_id as id from unrelated_reports"),
          ).toEqual([{ id: 2 }]);
        }),
      () => query("drop table unrelated_reports").pipe(Effect.ignore),
    ),
  );

  it.effect(
    "refuses a processing receipt or recording for a purged project",
    () =>
      Effect.gen(function* test() {
        yield* query(AGED_DELETE);
        expect((yield* purgeWithIdentity()).projects).toBe(1);
        const late = yield* Effect.forEach(
          [
            `insert into basin_receipts (project_id, uuid, event, utc_day, received_at, slot)
            values (2, gen_random_uuid(), 'late', 0, now(), 0)`,
            `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
            values (2, 'late', 'u', now(), now(), now())`,
          ],
          (text) => Effect.exit(query(text)),
        );
        expect(late.map((exit) => Exit.isFailure(exit))).toEqual([true, true]);
      }),
  );

  it.effect(
    "retires every build of the project and drops its files before its rows",
    () =>
      Effect.gen(function* test() {
        yield* query(
          `insert into basin_identity_builds (project_id, build_id, state)
            values (2, 'live-2', 'active'), (2, 'next-2', 'candidate'), (1, 'live-1', 'active')`,
        );
        yield* query(AGED_DELETE);
        const early = yield* purgeWithIdentity({
          rowsPerBatch: 5000,
          batchesPerRun: 100,
          identityGraceMs: 60_000,
        });
        expect(early.projects).toBe(0);
        expect(yield* buildsOf(2)).toEqual([
          { build: "b-2", state: "retired" },
          { build: "live-2", state: "retired" },
          { build: "next-2", state: "retired" },
        ]);
        expect(droppedBuilds).toEqual([]);
        expect(
          yield* query(
            "select project_id::int as id from basin_identity_candidates order by 1",
          ),
        ).toEqual([{ id: 1 }]);
        expect((yield* purgeWithIdentity()).projects).toBe(1);
        expect(droppedBuilds.toSorted()).toEqual([
          "2/b-2",
          "2/live-2",
          "2/next-2",
        ]);
        expect(yield* buildsOf(2)).toEqual([]);
        expect(yield* buildsOf(1)).toEqual([
          { build: "b-1", state: "retired" },
          { build: "live-1", state: "active" },
        ]);
      }),
  );

  it.effect("keeps identity builds and the project without a writer", () =>
    Effect.gen(function* test() {
      yield* query(AGED_DELETE);
      const summary = yield* purgeDeletedProjects();
      expect(summary.projects).toBe(0);
      expect(yield* buildsOf(2)).toEqual([{ build: "b-2", state: "retired" }]);
      expect(
        yield* query("select id::int as id from projects order by id"),
      ).toEqual([{ id: 1 }, { id: 2 }]);
      expect((yield* purgeWithIdentity()).projects).toBe(1);
      expect(droppedBuilds).toEqual(["2/b-2"]);
    }),
  );

  it.effect("waits out the landing delay before purging", () =>
    Effect.gen(function* test() {
      yield* query("update projects set deleting_at = now() where id = 2");
      const summary = yield* purgeWithIdentity();
      expect(summary).toEqual({ projects: 0, rows: 0, objects: 0 });
      expect(objectsOf(2)).toBeGreaterThan(0);
      expect(
        yield* query(
          "select count(*)::int as count from basin_retention where deleted_at is not null",
        ),
      ).toEqual([{ count: 0 }]);
      yield* query(
        "update projects set deleting_at = now() - make_interval(secs => 136) where id = 2",
      );
      expect((yield* purgeWithIdentity()).projects).toBe(1);
      expect(objectsOf(2)).toBe(0);
    }),
  );

  it.effect("leaves projects nobody deleted alone", () =>
    Effect.gen(function* test() {
      const summary = yield* purgeWithIdentity();
      expect(summary).toEqual({ projects: 0, rows: 0, objects: 0 });
      expect(objectsOf(2)).toBeGreaterThan(0);
    }),
  );
});
