import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Result,
  Schema,
} from "effect";

import { postgresDatabase } from "../../db/database.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { testDatabaseLayer } from "../testing/test-database.ts";
import { boundedPersonQuery, inQuerySlot } from "./query-slots.ts";

const adminLayer = postgresDatabase(testDatabaseLayer(2)).pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  Layer.orDie,
);
const replays = bucketReplayStore(memoryBucket());
const KEY = "phx_test_accounts_key";
const ANA = "00000000-0000-4000-8000-0000000000a1";
const TESS = "00000000-0000-4000-8000-0000000000a2";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const list = (params = "") =>
  Effect.map(
    app.call(
      `/api/projects/1/session_recordings/${params}`,
      { headers: { authorization: `Bearer ${KEY}` } },
      { database: adminLayer, replays },
    ),
    ({ status, body }) => ({ status, body }),
  );

const decodeIds = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Array(Schema.Struct({ id: Schema.String })),
  }),
);

const ids = (params = "") =>
  Effect.map(list(params), ({ body }) =>
    decodeIds(body).results.map((each) => each.id),
  );

const EMAIL_ANA = encodeURIComponent(
  JSON.stringify([
    { type: "person", key: "email", operator: "icontains", value: "ana" },
  ]),
);

const ONLY_ANA = encodeURIComponent(JSON.stringify(["ana"]));

const testAccountFilters = (filter: object) =>
  query(
    `update projects set settings = '${JSON.stringify({ test_account_filters: [filter] })}' where id = 1`,
  );

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate person_distinct_ids, persons, session_recordings, api_keys, projects restart identity cascade",
    );
    yield* query("insert into projects (token, name) values ('phc_ta', 'one')");
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'one', '${yield* hashedKey(KEY)}')`,
    );
    yield* query(
      `insert into persons (id, project_id, root_distinct_id, root_generation, properties) values
        ('${ANA}', 1, 'ana', 0, '{"email": "ana@example.com"}'),
        ('${TESS}', 1, 'tess', 0, '{"email": "tess@test.com"}')`,
    );
    yield* query(
      `insert into person_distinct_ids (project_id, distinct_id, person_id) values
        (1, 'ana', '${ANA}'), (1, 'tess', '${TESS}')`,
    );
    yield* query(
      `insert into session_recordings
        (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
      values (1, 'real', 'ana', now() - interval '1 hour', now(), now()),
        (1, 'tested', 'tess', now() - interval '2 hours', now(), now()),
        (1, 'anonymous', 'nobody', now() - interval '3 hours', now(), now())`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "filter_test_accounts on the recordings list",
  (it) => {
    it.effect(
      "keeps only recordings of persons the filters pass (https://docs.pydantic.dev/2.11/api/standard_library_types/#booleans)",
      () =>
        Effect.gen(function* test() {
          yield* testAccountFilters({
            key: "email",
            value: "@test.com",
            operator: "not_icontains",
            type: "person",
          });
          expect(yield* ids()).toEqual(["real", "tested", "anonymous"]);
          expect(yield* ids("?filter_test_accounts=true")).toEqual([
            "real",
            "anonymous",
          ]);
          expect(yield* ids('?filter_test_accounts="1"')).toHaveLength(2);
          const either = encodeURIComponent(
            JSON.stringify([
              {
                type: "person",
                key: "email",
                value: "@test.com",
                operator: "icontains",
              },
              { type: "person", key: "distinct_id", value: "nobody" },
            ]),
          );
          expect(
            yield* ids(
              `?filter_test_accounts=true&operand=OR&properties=${either}`,
            ),
          ).toEqual(["anonymous"]);
          expect(yield* ids("?filter_test_accounts=null")).toHaveLength(3);
          expect(yield* ids("?filter_test_accounts=0")).toHaveLength(3);
        }),
    );

    it.effect(
      "shares the person-query budget for recordings that are filtered or sorted by activity",
      () =>
        Effect.gen(function* test() {
          yield* testAccountFilters({
            key: "email",
            value: "@test.com",
            operator: "not_icontains",
            type: "person",
          });
          const sql = yield* PgClient.PgClient;
          const original = yield* sql`show statement_timeout`;
          expect(
            yield* boundedPersonQuery(1, sql`show statement_timeout`),
          ).toEqual([{ statement_timeout: "5s" }]);
          expect(yield* sql`show statement_timeout`).toEqual(original);
          const taken = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* query(
                  "select pg_advisory_xact_lock(hashtext('openhawk-person-project-slots:1'), slot) from generate_series(0, 1) as slot",
                );
                yield* Deferred.done(taken, Exit.void);
                yield* Deferred.await(release);
              }),
            ),
          );
          yield* Deferred.await(taken);
          const ordinary = yield* list();
          const [filtered, searched, byId, byActivity] = yield* Effect.all(
            [
              list("?filter_test_accounts=true"),
              list(`?properties=${EMAIL_ANA}`),
              list(`?distinct_ids=${ONLY_ANA}`),
              list("?order=activity_score"),
            ],
            { concurrency: 4 },
          );
          yield* Deferred.done(release, Exit.void);
          yield* Fiber.join(holder);
          expect(filtered.status).toBe(429);
          expect(searched.status).toBe(429);
          expect(byId.status).toBe(429);
          expect(byActivity.status).toBe(429);
          expect(ordinary.status).toBe(200);
          expect((yield* list("?filter_test_accounts=true")).status).toBe(200);
        }),
      15_000,
    );

    it.effect("runs filtered recordings while every SQL slot is taken", () =>
      Effect.gen(function* test() {
        yield* testAccountFilters({
          key: "email",
          value: "@test.com",
          operator: "not_icontains",
          type: "person",
        });
        const sql = yield* PgClient.PgClient;
        const taken = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* query(
                "select pg_advisory_xact_lock(hashtext('openhawk-sql-slots'), slot) from generate_series(0, 3) as slot",
              );
              yield* query(
                "select pg_advisory_xact_lock(hashtext('openhawk-sql-project-slots:1'), slot) from generate_series(0, 2) as slot",
              );
              yield* Deferred.done(taken, Exit.void);
              yield* Deferred.await(release);
            }),
          ),
        );
        yield* Deferred.await(taken);
        const filtered = yield* list("?filter_test_accounts=true");
        const searched = yield* list(`?properties=${EMAIL_ANA}`);
        yield* Deferred.done(release, Exit.void);
        yield* Fiber.join(holder);
        expect(filtered.status).toBe(200);
        expect(searched.status).toBe(200);
      }),
    );

    it.effect(
      "leaves every SQL slot free while the person pool is full",
      () =>
        Effect.gen(function* test() {
          const sql = yield* PgClient.PgClient;
          const taken = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* query(
                  "select pg_advisory_xact_lock(hashtext('openhawk-person-slots'), slot) from generate_series(0, 3) as slot",
                );
                yield* query(
                  "select pg_advisory_xact_lock(hashtext('openhawk-person-project-slots:1'), slot) from generate_series(0, 1) as slot",
                );
                yield* Deferred.done(taken, Exit.void);
                yield* Deferred.await(release);
              }),
            ),
          );
          yield* Deferred.await(taken);
          const person = yield* Effect.result(
            boundedPersonQuery(2, sql`select 1 as one`),
          );
          const admitted = yield* Effect.result(
            inQuerySlot(1, sql`select 1 as one`),
          );
          yield* Deferred.done(release, Exit.void);
          yield* Fiber.join(holder);
          expect(Result.isFailure(person) && person.failure).toMatchObject({
            status: 429,
          });
          expect(Result.isSuccess(admitted) && admitted.success).toEqual([
            { one: 1 },
          ]);
        }),
      15_000,
    );

    it.effect("filters nothing out when the project has no filters", () =>
      Effect.gen(function* test() {
        expect(yield* ids("?filter_test_accounts=true")).toHaveLength(3);
      }),
    );

    it.effect(
      "refuses a value that isn't a boolean, and event filters (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/products/session_replay/backend/logic/recordings_query_params.py#L27-L59, https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/products/session_replay/backend/queries/utils.py#L194-L212)",
      () =>
        Effect.gen(function* test() {
          const refused = {
            status: 400,
            body: { attr: "filter_test_accounts" },
          };
          expect(yield* list("?filter_test_accounts=maybe")).toMatchObject(
            refused,
          );
          for (const filter of [
            { key: "$host", value: "x" },
            { type: "cohort", key: "id", value: "4" },
            { type: "flag", key: "1", value: true },
          ]) {
            yield* testAccountFilters(filter);
            expect(yield* list("?filter_test_accounts=true")).toMatchObject(
              refused,
            );
          }
        }),
    );
  },
);
