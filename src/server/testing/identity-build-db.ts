import { PgClient } from "@effect/sql-pg";
import { expect } from "@effect/vitest";
import { Clock, Effect, Result, Schedule } from "effect";
import { HttpBody } from "effect/http";
import type { HttpClient, HttpClientRequest } from "effect/http";

import { LAKE_ANSWERS } from "../api/lake-answers.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { readEvents } from "../storage/basin-reader.ts";
import type { ScopeName } from "../storage/basin-scope.ts";
import { scopedAs } from "../storage/basin-scope.ts";
import { EventQuery } from "../storage/event-query.ts";
import type { BuildWriter } from "../storage/identity-build.ts";
import { aliasRows } from "../storage/identity-build.ts";
import type { LakeSeqQuery } from "../storage/identity-log.ts";
import {
  aliasStates,
  identityState,
  lakeSeqQuery,
} from "../storage/identity-log.ts";
import type { PublishOptions } from "../storage/identity-publisher.ts";
import { publishIdentityBuild } from "../storage/identity-publisher.ts";
import { personKeyEntries } from "../storage/person-identity.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import type { TestServices } from "./admin-database.ts";
import { databaseOn } from "./admin-database.ts";
import {
  localIdentityCatalog,
  resetIdentityBuilds,
  visibleBuildRows,
} from "./identity-build.ts";
import type { Faults } from "./identity-publisher-faults.ts";
import { withFaults } from "./identity-publisher-faults.ts";
import type { issueArchive } from "./issue-archive.ts";
import { archiveQuery, withIssueArchive } from "./issue-archive.ts";
import { hashedKey } from "./keys.ts";
import {
  call as personsCall,
  query,
  sinkLayer,
  write as send,
} from "./persons-fixture.ts";
import { resetSentRows } from "./projected-stream.ts";

export const call = (...args: Parameters<typeof personsCall>) =>
  withIssueArchive(personsCall(...args));
export const write = (batch: readonly IngestEvent[]) =>
  send(batch, { replay: true }).pipe(Effect.provide(sinkLayer));
export const fresh = (item: IngestEvent): IngestEvent => ({
  ...item,
  timestamp: new Date(Date.now() - 1000).toISOString(),
  receivedAt: new Date(Date.now() + 1).toISOString(),
});
const databaseMillis = Effect.flatMap(PgClient.PgClient, (sql) =>
  Effect.map(
    sql<{
      readonly at: string;
    }>`select floor(extract(epoch from clock_timestamp()) * 1000)::text as at`,
    (rows) => Number(rows[0]?.at),
  ),
);

export const clocksMovedOn = Effect.gen(function* waitForLaterMillisecond() {
  const mark = Math.max(yield* Clock.currentTimeMillis, yield* databaseMillis);
  yield* Effect.repeat(Effect.all([Clock.currentTimeMillis, databaseMillis]), {
    schedule: Schedule.spaced("1 millis"),
    until: ([wall, database]) => wall > mark && database > mark,
  });
}).pipe(Effect.orDie);

export const reset = Effect.gen(function* resetIdentityBuildTest() {
  resetSentRows();
  resetIdentityBuilds();
  yield* query(
    "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, error_issues, api_keys, basin_identity_outbox, basin_identity_state, projects restart identity cascade",
  );
  yield* query(
    "insert into projects (token, name) values ('phc_test', 'test'), ('phc_other', 'other')",
  );
  yield* query(
    `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey("phx_test_key")}')`,
  );
});

export const inArchive = <Value, Failure>(
  effect: Effect.Effect<Value, Failure, EventQuery | TestServices>,
) =>
  Effect.gen(function* archive() {
    const sql = yield* PgClient.PgClient;
    return yield* withIssueArchive(
      effect.pipe(Effect.provide(databaseOn(sql)), Effect.orDie),
    );
  });
export const withLake = <Value, Failure, Requirements>(
  use: (lake: LakeSeqQuery) => Effect.Effect<Value, Failure, Requirements>,
) => Effect.flatMap(EventQuery, (events) => use(lakeSeqQuery(events)));

export const publishOnce = (
  writer: BuildWriter,
  options: PublishOptions = {},
  faults: Faults = {},
) =>
  inArchive(
    withLake((lake) =>
      withFaults(writer, lake, faults, (faulty, seq) =>
        publishIdentityBuild(1, faulty, seq, options),
      ),
    ),
  );
export const publish = (writer: BuildWriter, options: PublishOptions = {}) =>
  Effect.gen(function* publishAll() {
    const kinds: string[] = [];
    for (let round = 0; round < 10; round += 1) {
      const result = yield* publishOnce(writer, options);
      kinds.push(result.kind);
      if (result.kind === "current" || result.kind === "pending") {
        break;
      }
    }
    return kinds;
  });

export const withCatalog = <Value, Failure, Needs>(
  body: (
    catalog: ReturnType<typeof localIdentityCatalog>,
    writer: BuildWriter,
  ) => Effect.Effect<Value, Failure, Needs>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const catalog = localIdentityCatalog();
      catalog.install();
      return catalog;
    }),
    (catalog) =>
      Effect.flatMap(catalog.writer(), (writer) => body(catalog, writer)),
    (catalog) =>
      Effect.sync(() => {
        catalog.uninstall();
      }),
  );

export const read = (text: string) => inArchive(readEvents(1, text));
export const status = (text: string) =>
  Effect.gen(function* readStatus() {
    const sql = yield* PgClient.PgClient;
    const result = yield* withIssueArchive(
      Effect.result(
        readEvents(1, text).pipe(
          Effect.catchTags(LAKE_ANSWERS),
          Effect.provide(databaseOn(sql)),
        ),
      ),
    );
    return Result.isSuccess(result)
      ? 200
      : Number(Reflect.get(new Object(result.failure), "status"));
  });

export const publishedState = Effect.flatMap(identityState(1), (state) =>
  state === undefined ? Effect.die("no identity state") : Effect.succeed(state),
);

export const requestText = (request: HttpClientRequest.HttpClientRequest) =>
  request.body instanceof HttpBody.Uint8Array
    ? new TextDecoder().decode(request.body.body)
    : "";

export const readThrough = (
  sql: Parameters<typeof databaseOn>[0],
  client: HttpClient.HttpClient,
  lakeOf: ReturnType<typeof issueArchive>["lake"],
  text: string,
  answers: typeof LAKE_ANSWERS = LAKE_ANSWERS,
) =>
  Effect.result(
    readEvents(1, text).pipe(
      Effect.catchTags(answers),
      Effect.provide(databaseOn(sql)),
      Effect.provideService(EventQuery, archiveQuery({ lake: lakeOf, client })),
    ),
  );

export const oracle = (
  text: string,
  name: ScopeName = "events",
  transform?: (query: string) => string,
) =>
  Effect.gen(function* oracleRead() {
    const pg = yield* PgClient.PgClient;
    return yield* withIssueArchive(
      Effect.gen(function* inline() {
        const sql = yield* PgClient.PgClient;
        const entries = (yield* personKeyEntries(1)) ?? [];
        const fences = yield* sql<{
          distinct_id: string | null;
          cutoff: string | null;
          floor: string;
          days: number;
          expired: string | null;
          incarnation: string;
        }>`
        select e.distinct_id, p.uuid::text as incarnation, p.event_retention_days as days,
          to_char(e.cutoff_received_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cutoff,
          null::text as expired,
          to_char((now() - make_interval(days => p.event_retention_days))
            at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as floor
        from projects p
        left join basin_erasure e on e.project_id = p.id and e.cutoff_received_at is not null
        where p.id = 1 order by e.distinct_id`;
        const data = yield* (yield* EventQuery).run(
          scopedAs(name)(1, fences, text, { personKeys: entries }),
        );
        return data.rows;
      }).pipe(Effect.provideService(PgClient.PgClient, pg), Effect.orDie),
      transform,
    );
  });

export const QUERIES = [
  "SELECT uuid, distinct_id, person_key FROM events ORDER BY uuid",
  "SELECT count(DISTINCT person_key) AS n FROM events",
  "SELECT count(*) AS n FROM events",
];
export const matchesOracle = Effect.gen(function* compare() {
  for (const text of QUERIES) {
    expect((yield* read(text)).rows, text).toEqual(yield* oracle(text));
  }
});

type VisibleRow = (typeof visibleBuildRows)[number];
const shape = (rows: readonly VisibleRow[]) =>
  rows
    .map((row) => [
      row.person_key,
      row.received_after,
      row.received_through,
      row.cutoff_received_at,
    ])
    .toSorted((left, right) => String(left[2]).localeCompare(String(right[2])));

export const buildMatchesPg = Effect.gen(function* compare() {
  const state = yield* identityState(1);
  const build = state?.build;
  expect(build).toBeDefined();
  expect(state?.published).toBe(state?.head);
  const trivial = JSON.stringify([[null, null, null, null]]);
  const byAlias = new Map<string, VisibleRow[]>();
  for (const row of visibleBuildRows) {
    if (
      row.project_id === 1 &&
      row.build_id === build?.id &&
      row.batch <= build.batch &&
      row.distinct_id !== null
    ) {
      byAlias.set(row.distinct_id, [
        ...(byAlias.get(row.distinct_id) ?? []),
        row,
      ]);
    }
  }
  const actual = new Map<string, unknown>();
  for (const [id, rows] of byAlias) {
    const latest = Math.max(...rows.map((row) => row.batch));
    const shown = shape(rows.filter((row) => row.batch === latest));
    if (JSON.stringify(shown) !== trivial) {
      actual.set(id, shown);
    }
  }
  const ids = yield* query<{ distinct_id: string }>(
    "select distinct_id from basin_identity_outbox where project_id = 1",
  );
  const expected = new Map<string, unknown>();
  for (const alias of yield* aliasStates(
    1,
    ids.map((row) => row.distinct_id),
  )) {
    const shown = shape(aliasRows(1, build?.id ?? "", 0, alias, true));
    if (JSON.stringify(shown) !== trivial) {
      expected.set(alias.distinctId, shown);
    }
  }
  expect(actual).toEqual(expected);
});

export const record = (
  index: number,
  distinctId: string,
  receivedAt: string,
): StreamRecord => ({
  project_id: 1,
  uuid: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
  event: "$pageview",
  distinct_id: distinctId,
  properties: "{}",
  timestamp: receivedAt,
  received_at: receivedAt,
  session_id: null,
  kind: "event",
  request_index: 0,
});
export const OLD = "2026-12-07T12:00:00.000Z";

export const seedMerged = (count: number, fenceEvery = 0) =>
  Effect.gen(function* seed() {
    yield* query(`
      insert into persons (id, project_id, properties, root_distinct_id, root_generation)
      select md5('p' || i)::uuid, 1, '{}', 'u' || i, 0 from generate_series(1, ${count}) i`);
    yield* query(`
      insert into person_distinct_ids (project_id, distinct_id, person_id)
      select 1, d, md5('p' || i)::uuid from generate_series(1, ${count}) i,
        lateral (values ('u' || i), ('a' || i)) v(d)`);
    if (fenceEvery > 0) {
      yield* query(`
        insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
        select 1, 'a' || i, now() from generate_series(${fenceEvery}, ${count}, ${fenceEvery}) i`);
    }
  });
export const fence = (id: string) =>
  query(
    `insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, '${id}', now())
     on conflict (project_id, distinct_id) do update set cutoff_received_at = greatest(basin_erasure.cutoff_received_at, excluded.cutoff_received_at)`,
  );
export const visible = Effect.map(
  read("SELECT uuid FROM events ORDER BY uuid"),
  (data) => data.rows.map((row) => String(row["uuid"])),
);
export const ownerId = (distinctId: string) =>
  Effect.map(
    query<{ id: string }>(
      `select person_id::text as id from person_distinct_ids where project_id = 1 and distinct_id = '${distinctId}'`,
    ),
    (rows) => rows[0]?.id,
  );
