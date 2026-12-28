import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { visibleBuildRows } from "../testing/identity-build.ts";
import {
  reset,
  publish,
  compact,
  compactPages,
  publishPages,
  withCatalog,
  read,
  ROWS,
  record,
  seedMerged,
  fence,
  advance,
  merge,
  once,
  hook,
  ANY,
} from "../testing/identity-publisher-db.ts";
import { query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import type { BuildWriter } from "./identity-build.ts";
import { identityState } from "./identity-log.ts";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })(
  "identity publisher: catch-up sizes",
  (it) => {
    for (const extras of [0, 40, 500, 2001]) {
      it.effect(
        `keeps the build key-complete when aliases move, are erased and arrive mid-scan (${String(extras)} arrivals)`,
        () =>
          withCatalog((_catalog, base) =>
            Effect.gen(function* test() {
              const sql = yield* PgClient.PgClient;
              yield* seedMerged(2);
              yield* query(
                "insert into person_distinct_ids (project_id, distinct_id, person_id) select 1, 'm' || i, md5('p1')::uuid from generate_series(1, 50001) i",
              );
              yield* merge("z-old", 1);
              yield* merge("z-gone", 1);
              sentRows.push(
                record(30, "z-old"),
                record(31, "z-gone"),
                record(32, "u1"),
                record(33, "u2"),
              );
              expect((yield* publishPages(base)).kind).toBe("published");
              yield* advance(base, "a1");
              const before = yield* read(ROWS);
              expect(before.rows.map((row) => row["person_key"])).toEqual([
                "d:u1",
                "d:u1",
                "d:u1",
                "d:u2",
              ]);
              const capture = (yield* identityState(1))?.head ?? 0;
              let moved = false;
              const writer: BuildWriter = {
                ...base,
                append: (rows) =>
                  Effect.gen(function* arrivals() {
                    yield* base.append(rows);
                    if (moved) {
                      return;
                    }
                    moved = true;
                    yield* query(
                      "update person_distinct_ids set person_id = md5('p2')::uuid where project_id = 1 and distinct_id = 'z-old'",
                    );
                    yield* fence("z-gone");
                    if (extras === 500) {
                      yield* query(
                        "insert into person_distinct_ids (project_id, distinct_id, person_id) select 1, repeat('zz', 110) || i, md5('p1')::uuid from generate_series(1, 500) i",
                      );
                    } else if (extras > 0) {
                      yield* query(
                        `insert into person_distinct_ids (project_id, distinct_id, person_id) select 1, 'zz-new' || i, md5('p1')::uuid from generate_series(1, ${String(extras)}) i`,
                      );
                    }
                  }).pipe(
                    Effect.provideService(PgClient.PgClient, sql),
                    Effect.orDie,
                  ),
              };
              const result = yield* compact(
                writer,
                { soft: ANY },
                {},
                compactPages,
              );
              expect(result.kind).toBe("promoted");
              expect(moved).toBe(true);
              const state = yield* identityState(1);
              expect(state?.build?.batch).toBe(1);
              expect(state?.published).toBeGreaterThan(capture);
              const own = (alias: string) =>
                visibleBuildRows.filter(
                  (row) =>
                    row.build_id === state?.build?.id &&
                    row.distinct_id === alias,
                );
              expect(own("z-old").some((row) => row.batch === 1)).toBe(true);
              expect(own("z-gone").some((row) => row.batch === 1)).toBe(true);
              const atSwap = yield* read(ROWS);
              const count = yield* read(
                "SELECT count(DISTINCT person_key) AS n FROM events",
              );
              expect(atSwap.rows.map((row) => row["distinct_id"])).toEqual([
                "z-old",
                "u1",
                "u2",
              ]);
              expect(atSwap.rows.map((row) => row["person_key"])).toEqual([
                "d:u2",
                "d:u1",
                "d:u2",
              ]);
              expect(Number(count.rows[0]?.["n"])).toBe(2);
              expect((yield* publish(base))[0]).toBe("current");
              expect(
                (yield* read(ROWS)).rows.map((row) => row["person_key"]),
              ).toEqual(["d:u2", "d:u1", "d:u2"]);
            }),
          ),
        180_000,
      );
    }

    for (const extras of [500, 2001]) {
      it.effect(
        `serves only real revisions from a key-complete build when the overlay is over the ${extras === 500 ? "SQL-size" : "key-count"} cap`,
        () =>
          withCatalog((_catalog, base) =>
            Effect.gen(function* test() {
              const sql = yield* PgClient.PgClient;
              yield* seedMerged(2);
              yield* query(
                "insert into person_distinct_ids (project_id, distinct_id, person_id) select 1, 'm' || i, md5('p1')::uuid from generate_series(1, 50001) i",
              );
              yield* merge("z-old", 1);
              yield* merge("z-gone", 1);
              sentRows.push(
                record(30, "z-old"),
                record(31, "z-gone"),
                record(32, "u1"),
                record(33, "u2"),
              );
              expect((yield* publishPages(base)).kind).toBe("published");
              yield* advance(base, "a1");
              let moved = false;
              const writer: BuildWriter = {
                ...base,
                append: (rows) =>
                  Effect.gen(function* arrivals() {
                    yield* base.append(rows);
                    if (moved) {
                      return;
                    }
                    moved = true;
                    yield* query(
                      "update person_distinct_ids set person_id = md5('p2')::uuid where project_id = 1 and distinct_id = 'z-old'",
                    );
                    yield* fence("z-gone");
                  }).pipe(
                    Effect.provideService(PgClient.PgClient, sql),
                    Effect.orDie,
                  ),
              };
              const flood =
                extras === 500
                  ? "insert into person_distinct_ids (project_id, distinct_id, person_id) select 1, repeat('yy', 1100) || i, md5('p1')::uuid from generate_series(1, 500) i"
                  : "insert into person_distinct_ids (project_id, distinct_id, person_id) select 1, 'yy-new' || i, md5('p1')::uuid from generate_series(1, 2001) i";
              const beforeSwap = yield* hook(
                once(query(flood).pipe(Effect.asVoid)),
              );
              const result = yield* compact(
                writer,
                { soft: ANY },
                { beforeSwap },
                compactPages,
              );
              expect(result.kind).toBe("promoted");
              const atSwap = yield* read(ROWS);
              expect(
                Reflect.get(Reflect.get(atSwap, "identity") ?? {}, "stale"),
              ).toBe(true);
              const count = yield* read(
                "SELECT count(DISTINCT person_key) AS n FROM events",
              );
              expect(atSwap.rows.map((row) => row["distinct_id"])).toEqual([
                "z-old",
                "u1",
                "u2",
              ]);
              expect(atSwap.rows.map((row) => row["person_key"])).toEqual([
                "d:u2",
                "d:u1",
                "d:u2",
              ]);
              expect(Number(count.rows[0]?.["n"])).toBe(2);
              expect((yield* publish(base))[0]).toBe("published");
            }),
          ),
        180_000,
      );
    }
  },
);
