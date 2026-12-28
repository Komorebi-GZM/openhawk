import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient } from "effect/http";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { compiled as compile, ENV } from "../hawkql/compile/testing.ts";
import {
  bookshopEvents,
  browserId,
  memberId,
} from "../hawkql/testing/bookshop-events.ts";
import { expectedRows } from "../hawkql/testing/bookshop-expected.ts";
import { bookshopQueries } from "../hawkql/testing/bookshop-queries.ts";
import { adminLayer, databaseOn } from "../testing/admin-database.ts";
import { dataFusionForSqlite } from "../testing/datafusion-sqlite.ts";
import {
  OLD,
  oracle,
  publish,
  record,
  requestText,
  reset,
  seedMerged,
  withCatalog,
} from "../testing/identity-build-db.ts";
import { archiveQuery, issueArchive } from "../testing/issue-archive.ts";
import { query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";
import { tableReferences } from "../testing/table-references.ts";
import { readEvents } from "./basin-reader.ts";
import type {
  PerReferenceScopes,
  ScopeName,
  ScopeRange,
} from "./basin-scope.ts";
import { EventQuery } from "./event-query.ts";
import { identityState, joinable } from "./identity-log.ts";
import { personKeyEntries } from "./person-identity.ts";
import type { StreamRecord } from "./stream-record.ts";

const SHAPES = {
  "self-join":
    "SELECT a.uuid, a.person_key AS a_key, b.distinct_id AS b_id FROM events a JOIN events b ON a.person_key = b.person_key ORDER BY a.uuid, b_id",
  "cte twice":
    "WITH e AS (SELECT uuid, person_key FROM events) SELECT x.uuid, y.uuid AS other FROM e x JOIN e y ON x.person_key = y.person_key ORDER BY x.uuid, other",
  subquery:
    "SELECT uuid, person_key FROM events WHERE person_key IN (SELECT person_key FROM events WHERE distinct_id = 'u1') ORDER BY uuid",
  union:
    "SELECT person_key AS k, count(*) AS n FROM (SELECT person_key FROM events WHERE distinct_id LIKE 'a%' UNION ALL SELECT person_key FROM events WHERE distinct_id LIKE 'u%') AS t GROUP BY k ORDER BY k",
};

const DAY0 = Date.parse("2026-12-15T00:00:00Z");
const EVENTS = bookshopEvents(DAY0);
const MEMBER = memberId(3);
const BROWSER = browserId(2);
const SHOPPING: StreamRecord[] = EVENTS.map((event, index) => ({
  project_id: 1,
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event: event.event,
  distinct_id: event.distinct_id,
  properties: JSON.stringify(event.properties),
  timestamp: event.timestamp,
  received_at: event.timestamp,
  kind: "event",
  session_id: null,
  request_index: 0,
}));
const DAILY = bookshopQueries([7, 30]).filter(
  (item) => item.name === "shoppersByDay" && item.form === "nested",
);
const model = (item: (typeof DAILY)[number]) =>
  expectedRows(item, EVENTS, Date.parse(ENV.now));
const syntax = (sql: string) => dataFusionForSqlite(hawkqlSyntax(sql));
const SCOPE: ScopeName = "openhawk_scoped_events";

const recorded = (
  text: string,
  scope: ScopeName = "events",
  ranges?: {
    readonly range: ScopeRange;
    readonly perReference?: PerReferenceScopes;
  },
  transform?: (sql: string) => string,
) =>
  Effect.gen(function* run() {
    const sql = yield* PgClient.PgClient;
    const bodies: string[] = [];
    const base = issueArchive(sentRows, transform);
    const client = HttpClient.make((request) => {
      bodies.push(requestText(request));
      return base.client.execute(request);
    });
    const data = yield* readEvents(1, text, {
      scope,
      range: ranges?.range,
      perReference: ranges?.perReference,
    }).pipe(
      Effect.provide(databaseOn(sql)),
      Effect.provideService(
        EventQuery,
        archiveQuery({ lake: base.lake, client }),
      ),
    );
    return { data, bodies };
  });

const dailyShoppers = (text: string) =>
  Effect.gen(function* run() {
    const result = compile(text, {
      projectId: 1,
      layout: ENV.layout,
    });
    expect(tableReferences(result.sql, SCOPE)).toBe(2);
    expect(result.pack).toBeUndefined();
    const { data, bodies } = yield* recorded(result.sql, SCOPE, result, syntax);
    const cells = data.rows.map((row) =>
      result.columns.map(({ internal }) => row[internal] ?? null),
    );
    return { result, data, cells, bodies };
  });

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(adminLayer, { excludeTestServices: true })(
  "events read more than once on the published identity build",
  (it) => {
    it.effect(
      "resolves person_key for every reference as the inline path does",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* loadParser();
            yield* seedMerged(300, 3);
            sentRows.push(
              record(1, "a1", OLD),
              record(2, "u1", OLD),
              record(3, "a2", OLD),
              record(4, "u2", OLD),
              record(5, "a3", OLD),
              record(6, "u3", OLD),
              record(7, "x9", OLD),
            );
            yield* publish(writer);
            expect(joinable(yield* identityState(1))).toBe(true);
            for (const [shape, text] of Object.entries(SHAPES)) {
              expect([shape, tableReferences(text, "events")]).toEqual([
                shape,
                2,
              ]);
              const { data, bodies } = yield* recorded(text);
              const expected = yield* oracle(text);
              expect([
                shape,
                bodies.length,
                bodies[0]?.includes("identity_proof"),
              ]).toEqual([shape, 1, true]);
              expect([shape, data.rows]).toEqual([shape, expected]);
              expect([shape, data.rows.length > 0]).toEqual([shape, true]);
            }
          }),
        ),
      240_000,
    );

    it.effect(
      "answers a self-join on person_id as the inline path does",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* loadParser();
            yield* seedMerged(300, 3);
            yield* query(`
              insert into persons (id, project_id, properties, root_distinct_id, root_generation)
              values (md5('${MEMBER}')::uuid, 1, '{}', '${MEMBER}', 0)`);
            yield* query(`
              insert into person_distinct_ids (project_id, distinct_id, person_id)
              values (1, '${MEMBER}', md5('${MEMBER}')::uuid), (1, '${BROWSER}', md5('${MEMBER}')::uuid)`);
            sentRows.push(...SHOPPING);
            yield* publish(writer);
            expect(joinable(yield* identityState(1))).toBe(true);
            let merged = 0;
            for (const item of DAILY) {
              const { result, data, cells, bodies } = yield* dailyShoppers(
                item.query,
              );
              merged +=
                JSON.stringify(cells) === JSON.stringify(model(item)) ? 0 : 1;
              const expected = yield* oracle(result.sql, SCOPE, syntax);
              const label = `${String(item.days)} ${String(item.zone)}`;
              expect([
                label,
                bodies.some((body) => body.includes("identity_proof")),
              ]).toEqual([label, true]);
              expect([label, data.rows]).toEqual([label, expected]);
            }
            expect(merged).toBe(DAILY.length);
          }),
        ),
      240_000,
    );

    it.effect(
      "answers a self-join on person_id with PostHog's rows when person_key does not fit inline",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* loadParser();
            yield* seedMerged(2100, 3);
            sentRows.push(...SHOPPING);
            yield* publish(writer);
            expect(joinable(yield* identityState(1))).toBe(true);
            expect(yield* personKeyEntries(1)).toBeNull();
            for (const item of DAILY) {
              const { cells, bodies } = yield* dailyShoppers(item.query);
              const expected = model(item);
              const label = `${String(item.days)} ${String(item.zone)}`;
              expect([
                label,
                bodies.length,
                bodies[0]?.includes("identity_proof"),
              ]).toEqual([label, 1, true]);
              expect([label, expected.length > 0]).toEqual([label, true]);
              expect([label, cells]).toEqual([label, expected]);
            }
          }),
        ),
      240_000,
    );
  },
);
