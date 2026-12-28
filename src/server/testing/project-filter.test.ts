import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parseSync } from "libpg-query";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { compiled } from "../hawkql/compile/testing.ts";
import { R2_SQL } from "../hawkql/engines/r2-sql.ts";
import type { Engine } from "../hawkql/printer.ts";
import { scopedIn } from "../storage/basin-scope.ts";
import { openInMemory } from "./duckdb-memory.ts";
import { DUCKDB_TREE, POSTGRES_TREE, storedScans } from "./stored-scans.ts";

beforeAll(() => loadParser());

const PROJECTS = [7, 8] as const;
const STORED = ["events_v1", "identity_state"];
const FENCE = {
  floor: "2016-01-01T00:00:00.000000Z",
  expired: null,
  days: 3650,
  distinct_id: null,
  cutoff: null,
  incarnation: "1",
};
const ERASED = {
  ...FENCE,
  distinct_id: "ann",
  cutoff: "2026-12-10T00:00:00.000000Z",
};
const BUILD = {
  id: "0193f6d2-7c1e-4abc-8000-00000000b11d",
  batch: 2,
  rows: 3,
  checksum: 3,
  base: { rows: 2, checksum: 2 },
  hasErasures: true,
};

const duckTree = (sql: string) =>
  Effect.gen(function* () {
    const { query } = yield* openInMemory([]);
    const { rows } = yield* query.run(
      `SELECT CAST(json_serialize_sql('${sql.replaceAll("'", "''")}') AS VARCHAR) AS tree`,
    );
    const tree: unknown = JSON.parse(String(rows[0]?.["tree"]));
    expect(tree).toMatchObject({ error: false });
    return tree;
  }).pipe(Effect.scoped);

const scansOn = {
  "R2 SQL": (sql: (engine: Engine) => string) =>
    Effect.sync(() =>
      storedScans(POSTGRES_TREE, parseSync(sql(R2_SQL)), STORED),
    ),
  DuckDB: (sql: (engine: Engine) => string) =>
    Effect.gen(function* () {
      const { query } = yield* openInMemory([]);
      const tree = yield* duckTree(sql(query.engine));
      return storedScans(DUCKDB_TREE, tree, STORED);
    }).pipe(Effect.scoped),
};

const finalSql =
  (
    text: string,
    projectId: number,
    fences: readonly (typeof FENCE | typeof ERASED)[],
    build?: typeof BUILD,
  ) =>
  (engine: Engine) => {
    const { sql, range, perReference } = compiled(text, {
      engine,
      projectId,
    });
    return scopedIn(engine)("openhawk_scoped_events")(projectId, fences, sql, {
      personKeys: [],
      build,
      range,
      perReference,
    });
  };

const QUERIES = [
  "select event from events",
  "select a.event from events as a left join events as b on a.uuid = b.uuid",
  "select n.x, a.event, b.event from (select 'x' as x) as n left join events as a on a.event = n.x left join events as b on b.uuid = a.uuid",
  "select e.event, s.$session_duration from events as e left join sessions as s on e.$session_id = s.session_id",
  "select a.person_id from events as a left join events as b on a.person_id = b.person_id",
  "select event from events where event not in (select event from events where timestamp > '2026-12-01')",
  "select event from events union all select distinct_id from events",
  "with e as (select event from events) select a.event from e as a left join e as b on a.event = b.event",
  "select arrayJoin(JSONExtractArrayRaw(properties, 'tags')) from events",
  "select max(event) over (partition by distinct_id) from events",
] as const;

describe.each(["R2 SQL", "DuckDB"] as const)(
  "every scan of a stored table on %s",
  (engine) => {
    it.effect.each(QUERIES)("reads only the asking project: %s", (text) =>
      Effect.gen(function* () {
        for (const asking of PROJECTS) {
          for (const { fences, build, tables } of [
            { fences: [FENCE], build: undefined, tables: ["events_v1"] },
            { fences: [FENCE, ERASED], build: BUILD, tables: STORED },
          ]) {
            const scans = yield* scansOn[engine](
              finalSql(text, asking, fences, build),
            );
            expect(
              [...new Set(scans.map(({ table }) => table))].toSorted(),
            ).toEqual(tables);
            expect(scans.filter(({ project }) => project !== asking)).toEqual(
              [],
            );
          }
        }
      }),
    );

    it.effect.each([
      "select 1 from events_v1",
      "select 1 from events_v1 where project_id = 7 or true",
      "select 1 from events_v1 where not (project_id = 7)",
      "select 1 from events_v1 where event = 'project_id = 7'",
      "select 1 from events_v1 as e(owner, project_id) where project_id = 7",
      "select 1 from q left join events_v1 as b on b.project_id = 7 where q.project_id = 7",
      "with q as (select 1 from events_v1) select 1 from q where project_id = 7",
      "select (select max(event) from events_v1) from q where project_id = 7",
    ])("counts as unfiltered in: %s", (sql) =>
      Effect.gen(function* () {
        expect(yield* scansOn[engine](() => sql)).toEqual([
          { table: "events_v1" },
        ]);
      }),
    );
  },
);
