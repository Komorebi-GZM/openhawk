import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";

import { basinEventQuery } from "../../stacks/cloudflare/event-query.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { EventQuery } from "../storage/event-query.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { RETENTION_LIMITS, enforceRetention } from "../storage/retention.ts";
import { SymbolStore, bucketSymbolStore } from "../storage/symbol-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import type { RecordingPageRequest } from "./recording-page.ts";
import { recordingPage } from "./recording-page.ts";

const services = Layer.mergeAll(
  adminLayer,
  WebCryptoLayer,
  Layer.succeed(EventQuery, basinEventQuery(Option.none())),
  Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
  Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
);

const SESSIONS = 300;
const BLOCKS_PER_SESSION = 4;
const EXPIRED = 3;
const ERASED = 2 * SESSIONS;
const NOW = "2026-12-10T00:00:00.000Z";

type Listed = Effect.Success<ReturnType<typeof recordingPage>>;

const idsOf = (rows: Listed) => rows.found.map(({ row }) => row.sessionId);

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const TuplesRead = Schema.Struct({ read: Schema.Finite });

const tuplesRead = (table: string) =>
  Effect.gen(function* read() {
    const sql = yield* PgClient.PgClient;
    const rows = yield* sql`
      select (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int as read
      from pg_stat_xact_user_tables where relname = ${table}
    `;
    return (yield* Schema.decodeUnknownEffect(TuplesRead)(rows[0])).read;
  });

const reads = Effect.all({
  recordings: tuplesRead("session_recordings"),
  blocks: tuplesRead("session_recording_blocks"),
});

const measured = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.flatMap(PgClient.PgClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* measure() {
        yield* sql`set local jit = off`;
        yield* sql`set local enable_seqscan = off`;
        yield* sql`set local enable_hashjoin = off`;
        yield* sql`set local enable_mergejoin = off`;
        const before = yield* reads;
        const value = yield* effect;
        const after = yield* reads;
        return {
          value,
          recordings: after.recordings - before.recordings,
          blocks: after.blocks - before.blocks,
        };
      }),
    ),
  );

const page = (
  order: RecordingPageRequest["order"],
  direction: RecordingPageRequest["direction"],
): RecordingPageRequest => ({
  projectId: 1,
  lane: "app",
  now: NOW,
  from: null,
  to: null,
  personUuid: null,
  distinctIds: [],
  sessionIds: [],
  events: [],
  personFilters: [],
  pageFilters: [],
  anyOf: null,
  operand: "AND",
  eventsFrom: "2026-01-01T00:00:00.000Z",
  eventsTo: null,
  order,
  direction,
  after: null,
  limit: 2,
  offset: 0,
});

beforeEach(() =>
  Effect.gen(function* seed() {
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, replay_erasures, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, replay_retention_days) values ('phc_test', 'test', 90)",
    );
    yield* query(`
      insert into session_recordings (project_id, session_id, distinct_id,
        first_timestamp, last_timestamp, retention_period_days, first_received_at)
      select 1, 's' || n, 'user-' || (n % 7),
        timestamptz '${NOW}' - make_interval(hours => n),
        timestamptz '${NOW}' - make_interval(hours => n) + make_interval(secs => n),
        case when n > ${SESSIONS - EXPIRED} then 1 else 90 end, timestamptz '${NOW}'
      from generate_series(1, ${SESSIONS}) n
    `);
    yield* query(`
      insert into session_recording_blocks (project_id, session_id, uuid, object_key,
        start_time, first_url, click_count, keypress_count,
        mouse_activity_count, console_log_count, console_warn_count,
        console_error_count, active_milliseconds, event_count,
        size, snapshot_source, snapshot_library)
      select r.project_id, r.session_id, gen_random_uuid(), concat('p/',r.project_id,'/s/',r.session_id,'/',b), r.first_timestamp,
        null, b, 0, 0, 0, 0, 0, 1000, 1, 10, 'web', 'web'
      from session_recordings r, generate_series(1, ${BLOCKS_PER_SESSION}) b
    `);
    yield* query(`
      insert into replay_erasures (project_id, session_id, erased_at,
        resweep_done_at)
      select 1, 'erased-' || n, timestamptz '${NOW}', timestamptz '${NOW}'
      from generate_series(1, ${ERASED}) n
    `);
    yield* query(
      "analyze session_recordings, session_recording_blocks, replay_erasures",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(services, { excludeTestServices: true })("recording page", (it) => {
  for (const [order, direction, first, indexed] of [
    ["start_time", "DESC", "s1", true],
    ["recording_ttl", "ASC", "s289", true],
    ["duration", "DESC", `s${SESSIONS - EXPIRED}`, false],
  ] as const) {
    it.effect(
      `reads only the listed page's recordings and blocks when ordered by ${order}`,
      () =>
        Effect.gen(function* test() {
          const { value, recordings, blocks } = yield* measured(
            recordingPage(page(order, direction)),
          );
          expect(idsOf(value)[0]).toBe(first);
          expect(value.found).toHaveLength(2);
          if (indexed) {
            expect(recordings).toBeLessThanOrEqual(2 * 2);
          }
          expect(blocks).toBeLessThanOrEqual(2 * 2 * BLOCKS_PER_SESSION);
        }),
    );
  }

  it.effect(
    "finds expired recordings without reading the ones still kept",
    () =>
      Effect.gen(function* test() {
        const { value, recordings } = yield* measured(
          enforceRetention(new Date(NOW), RETENTION_LIMITS),
        );
        expect(value.recordings).toBe(EXPIRED);
        expect(recordings).toBeLessThanOrEqual(EXPIRED * 3);
      }),
  );

  it.effect(
    "keeps a recording's stored expiry in step with its start and retention",
    () =>
      Effect.gen(function* test() {
        yield* query(
          "update session_recordings set first_timestamp = '2026-01-31T23:00:00Z', retention_period_days = 30 where session_id = 's1'",
        );
        expect(
          yield* query(
            "select expires_at = timestamptz '2026-03-02T00:00:00Z' as exact from session_recordings where session_id = 's1'",
          ),
        ).toEqual([{ exact: true }]);
      }),
  );

  for (const order of ["start_time", "recording_ttl", "duration"] as const) {
    for (const direction of ["ASC", "DESC"] as const) {
      it.effect(
        `pages by ${order} ${direction} through the rows of one larger page`,
        () =>
          Effect.gen(function* test() {
            yield* query(
              "update session_recordings set first_timestamp = (select first_timestamp from session_recordings where session_id = 's5') where session_id in ('s1', 's2', 's3')",
            );
            const whole = idsOf(
              yield* recordingPage({ ...page(order, direction), limit: 9 }),
            );
            const paged: string[] = [];
            let after: RecordingPageRequest["after"] = null;
            for (let round = 0; round < 3; round += 1) {
              const rows: Listed = yield* recordingPage({
                ...page(order, direction),
                limit: 3,
                after,
              });
              paged.push(...idsOf(rows));
              const last = rows.found.at(-1);
              after =
                last === undefined
                  ? null
                  : {
                      value: last.row.orderValue,
                      sessionId: last.row.sessionId,
                    };
            }
            expect(paged).toEqual(whole);
            expect(
              idsOf(
                yield* recordingPage({
                  ...page(order, direction),
                  limit: 3,
                  offset: 3,
                }),
              ),
            ).toEqual(whole.slice(3, 6));
          }),
      );
    }
  }

  it.effect("answers a cursor beyond any stored time with an empty page", () =>
    Effect.gen(function* test() {
      for (const order of ["start_time", "recording_ttl"] as const) {
        const { found } = yield* recordingPage({
          ...page(order, "ASC"),
          after: { value: 1e20, sessionId: "s1" },
        });
        expect(found).toEqual([]);
      }
    }),
  );
});
