import { PgClient } from "@effect/sql-pg";
import { expect } from "@effect/vitest";
import { Effect, Result } from "effect";
import { Statement } from "effect/sql";

import type { DeltaThresholds } from "../../identity-log/identity-builds.ts";
import { LAKE_ANSWERS } from "../api/lake-answers.ts";
import { readEvents, scopedEvents } from "../storage/basin-reader.ts";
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
import {
  collectIdentityBuilds,
  compactIdentityBuild,
  compactIdentityBuilds,
  publishIdentityBuild,
} from "../storage/identity-publisher.ts";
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
import { withIssueArchive } from "./issue-archive.ts";
import { query } from "./persons-fixture.ts";
import { resetSentRows, sentRows } from "./projected-stream.ts";

export const reset = Effect.gen(function* resetPublisherTest() {
  resetSentRows();
  resetIdentityBuilds();
  yield* query(
    "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, error_issues, api_keys, basin_identity_outbox, basin_identity_state, projects restart identity cascade",
  );
  yield* query(
    "insert into projects (token, name) values ('phc_test', 'test'), ('phc_other', 'other')",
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
export const tryInArchive = <Value, Failure>(
  effect: Effect.Effect<Value, Failure, EventQuery | TestServices>,
) =>
  Effect.gen(function* archive() {
    const sql = yield* PgClient.PgClient;
    return yield* withIssueArchive(
      Effect.result(effect.pipe(Effect.provide(databaseOn(sql)))),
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
export const publish = (
  writer: BuildWriter,
  options: PublishOptions = {},
  faults: Faults = {},
) =>
  Effect.gen(function* publishAll() {
    const kinds: string[] = [];
    for (let round = 0; round < 10; round += 1) {
      const result = yield* publishOnce(writer, options, faults);
      kinds.push(result.kind);
      if (result.kind === "current" || result.kind === "pending") {
        break;
      }
    }
    return kinds;
  });
export const compact = (
  writer: BuildWriter,
  options: PublishOptions = {},
  faults: Faults = {},
  run = compactIdentityBuild,
) =>
  inArchive(
    withLake((lake) =>
      withFaults(writer, lake, faults, (faulty, seq) =>
        run(1, faulty, seq, options),
      ),
    ),
  );
export const compactPages = (
  ...args: Parameters<typeof compactIdentityBuild>
) =>
  compactIdentityBuild(...args).pipe(
    Effect.repeat({ while: ({ kind }) => kind === "waiting" }),
  );
export const publishPages = (writer: BuildWriter) =>
  publishOnce(writer).pipe(
    Effect.repeat({ while: ({ kind }) => kind === "pending" }),
  );
export const compactAll = (writer: BuildWriter, options: PublishOptions = {}) =>
  inArchive(
    withLake((lake) => compactIdentityBuilds(writer, lake, 4, options)),
  );
export const collect = (writer: BuildWriter) =>
  collectIdentityBuilds(writer, { graceMs: 0 });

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

export const counting = (writer: BuildWriter) => {
  const bases = new Set<string>();
  const wrapped: BuildWriter = {
    append: (rows) => {
      for (const row of rows) {
        if (row.batch === 0) {
          bases.add(row.build_id);
        }
      }
      return writer.append(rows);
    },
    collect: writer.collect,
  };
  return { writer: wrapped, bases };
};

const statusOf = (failure: unknown): unknown =>
  typeof failure === "object" && failure !== null
    ? Reflect.get(failure, "status")
    : undefined;

export interface ReadPauses {
  readonly beforePin: Effect.Effect<void>;
  readonly beforeLakeQuery: Effect.Effect<void>;
}

const NO_PAUSES: ReadPauses = {
  beforePin: Effect.void,
  beforeLakeQuery: Effect.void,
};

const paused = <Value, Failure, Requirements>(
  call: Effect.Effect<Value, Failure, Requirements>,
  pauses: ReadPauses,
) =>
  Effect.flatMap(EventQuery, (events) =>
    call.pipe(
      Effect.provideService(EventQuery, {
        ...events,
        run: (sql, maxBytes) =>
          Effect.andThen(pauses.beforeLakeQuery, events.run(sql, maxBytes)),
      }),
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        /insert\s+into\s+basin_identity_pins\b/iu.test(
          statement.compile(true)[0],
        )
          ? Effect.as(pauses.beforePin, statement)
          : Effect.succeed(statement),
      ),
    ),
  );

export const read = (text: string, pauses: ReadPauses = NO_PAUSES) =>
  inArchive(paused(readEvents(1, text), pauses));
export const status = (text: string, pauses: ReadPauses = NO_PAUSES) =>
  Effect.gen(function* readStatus() {
    const sql = yield* PgClient.PgClient;
    const result = yield* withIssueArchive(
      Effect.result(
        paused(readEvents(1, text), pauses).pipe(
          Effect.catchTags(LAKE_ANSWERS),
          Effect.provide(databaseOn(sql)),
        ),
      ),
    );
    return Result.isSuccess(result) ? 200 : Number(statusOf(result.failure));
  });

export const oracle = (text: string) =>
  inArchive(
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
        scopedEvents(1, fences, text, { personKeys: entries }),
      );
      return data.rows;
    }),
  );

export const ROWS =
  "SELECT uuid, distinct_id, person_key FROM events ORDER BY uuid";
const QUERIES = [
  ROWS,
  "SELECT count(DISTINCT person_key) AS n FROM events",
  "SELECT count(*) AS n FROM events",
];
export const matchesOracle = Effect.gen(function* compare() {
  for (const text of QUERIES) {
    expect((yield* read(text)).rows, text).toEqual(yield* oracle(text));
  }
});

const shape = (rows: readonly (typeof visibleBuildRows)[number][]) =>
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
  const byAlias = new Map<string, (typeof visibleBuildRows)[number][]>();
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

const OLD = "2026-12-07T12:00:00.000Z";
export const record = (index: number, distinctId: string): StreamRecord => ({
  project_id: 1,
  uuid: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
  event: "$pageview",
  distinct_id: distinctId,
  properties: "{}",
  timestamp: OLD,
  received_at: OLD,
  session_id: null,
  kind: "event",
  request_index: 0,
});

export const seedMerged = (count: number) =>
  Effect.gen(function* seed() {
    yield* query(`
      insert into persons (id, project_id, properties, root_distinct_id, root_generation)
      select md5('p' || i)::uuid, 1, '{}', 'u' || i, 0 from generate_series(1, ${count}) i`);
    yield* query(`
      insert into person_distinct_ids (project_id, distinct_id, person_id)
      select 1, d, md5('p' || i)::uuid from generate_series(1, ${count}) i,
        lateral (values ('u' || i), ('a' || i)) v(d)`);
  });
export const fence = (id: string) =>
  query(
    `insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, '${id}', now())
     on conflict (project_id, distinct_id) do update set cutoff_received_at = greatest(basin_erasure.cutoff_received_at, excluded.cutoff_received_at)`,
  );
export const advance = (writer: BuildWriter, alias: string) =>
  Effect.gen(function* publishErasure() {
    yield* fence(alias);
    expect(
      (yield* inArchive(
        withLake((lake) => publishIdentityBuild(1, writer, lake)),
      )).kind,
    ).toBe("published");
  });
export const merge = (alias: string, person: number) =>
  query(
    `insert into person_distinct_ids (project_id, distinct_id, person_id) values (1, '${alias}', md5('p${String(person)}')::uuid)`,
  );
export const visible = Effect.map(
  read("SELECT uuid FROM events ORDER BY uuid"),
  (data) => data.rows.map((row) => String(row["uuid"])),
);
export const registry = query<{ build_id: string; state: string }>(
  "select build_id, state from basin_identity_builds where project_id = 1 order by build_id",
);
export const candidateRow = query<{ build_id: string; losses: number }>(
  "select build_id, losses from basin_identity_candidates where project_id = 1",
);
export const rowsOfBuild = (id: string | undefined) =>
  visibleBuildRows.filter((row) => row.build_id === id).length;
export const once = <Failure>(
  effect: Effect.Effect<void, Failure, TestServices>,
) => {
  let fired = false;
  return Effect.suspend(() => {
    if (fired) {
      return Effect.void;
    }
    fired = true;
    return effect;
  });
};
export const hook = <Failure>(
  effect: Effect.Effect<void, Failure, TestServices>,
) =>
  Effect.map(PgClient.PgClient, (sql) =>
    effect.pipe(Effect.provide(databaseOn(sql)), Effect.orDie),
  );

export const NEVER: DeltaThresholds = { rows: 1e9, bytes: 1e15, files: 1e6 };
export const ANY: DeltaThresholds = { ...NEVER, rows: 1 };

export const setup = (writer: BuildWriter) =>
  Effect.gen(function* prepare() {
    yield* seedMerged(300);
    sentRows.push(
      record(1, "a1"),
      record(2, "u1"),
      record(3, "a2"),
      record(4, "x1"),
      record(5, "a3"),
    );
    expect((yield* publish(writer))[0]).toBe("published");
    yield* fence("a2");
    expect((yield* publish(writer))[0]).toBe("published");
    const state = yield* identityState(1);
    expect(state?.build?.batch).toBe(1);
    yield* matchesOracle;
    return state;
  });
