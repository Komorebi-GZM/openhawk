import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { LISTABLE_ORDERS, ORDER_DIRECTIONS } from "./recording-order.ts";

const replays = bucketReplayStore(memoryBucket());

const KEY = "phx_test_key";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const ListedPage = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({ id: Schema.String, recording_duration: Schema.Finite }),
  ),
  next_cursor: Schema.optional(Schema.String),
});

const listed = (params: string) =>
  Effect.gen(function* list() {
    const answer = yield* app.call(
      `/api/projects/1/session_recordings?${params}`,
      { headers: { authorization: `Bearer ${KEY}` } },
      { database: adminLayer, replays },
    );
    expect(answer.status).toBe(200);
    return yield* Schema.decodeUnknownEffect(ListedPage)(answer.body);
  });

const pagedIds = (params: string, limit: number) =>
  Effect.gen(function* pages() {
    const ids: string[] = [];
    let cursor = "";
    for (;;) {
      const page: typeof ListedPage.Type = yield* listed(
        `${params}&limit=${limit}${cursor}`,
      );
      ids.push(...page.results.map(({ id }) => id));
      if (page.next_cursor === undefined) {
        return ids;
      }
      cursor = `&after=${encodeURIComponent(page.next_cursor)}`;
    }
  });

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, replay_retention_days) values ('phc_test', 'test', 30)",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
    );
    yield* query(
      "insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, retention_period_days, first_received_at) select 1, 's' || n, 'user-1', date_trunc('second', now()) - make_interval(mins => n), date_trunc('second', now()) - make_interval(mins => n) + make_interval(secs => n), 30, now() from generate_series(1, 5) n",
    );
    yield* query(
      "update session_recordings set last_timestamp = timestamptz '9000-01-01T00:00:00Z' where session_id = 's3'",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "a recording spanning more than 68 years",
  (it) => {
    it.effect.each(LISTABLE_ORDERS)(
      "pages with the others by %s in both directions by the API cursor",
      (order) =>
        Effect.gen(function* test() {
          for (const direction of ORDER_DIRECTIONS) {
            const params = `order=${order}&order_direction=${direction}`;
            const whole = (yield* listed(`${params}&limit=10`)).results.map(
              ({ id }) => id,
            );
            expect(whole.toSorted()).toEqual(["s1", "s2", "s3", "s4", "s5"]);
            for (const limit of [1, 2]) {
              expect({
                direction,
                limit,
                ids: yield* pagedIds(params, limit),
              }).toEqual({ direction, limit, ids: whole });
            }
          }
        }),
    );

    it.effect("lists first by duration with its whole duration", () =>
      Effect.gen(function* test() {
        const [stored] = yield* query<{ span: string }>(
          "select (extract(epoch from last_timestamp) - extract(epoch from first_timestamp))::bigint::text as span from session_recordings where session_id = 's3'",
        );
        const longest = yield* listed("order=duration&order_direction=DESC");
        expect(longest.results[0]).toEqual({
          id: "s3",
          recording_duration: Number(stored?.span),
        });
      }),
    );
  },
);
