import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";

const KEY = "phx_persons_search_key";
const ALICE = "0193f6d2-0000-7000-8000-0000000000a1";
const BOB = "0193f6d2-0000-7000-8000-0000000000b0";
const CAROL = "0193f6d2-0000-7000-8000-0000000000c0";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const Listed = Schema.Struct({
  results: Schema.Array(Schema.Struct({ uuid: Schema.String })),
});
const decodeListed = Schema.decodeUnknownSync(Listed);

const asked = (search: string) =>
  app.call(
    `/api/projects/1/persons/?${search}`,
    { headers: { authorization: `Bearer ${KEY}` } },
    { database: adminLayer },
  );

const found = (search: string) =>
  Effect.gen(function* list() {
    const answer = yield* asked(search);
    expect(answer.status).toBe(200);
    return decodeListed(answer.body).results.map((row) => row.uuid);
  });

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate person_distinct_ids, persons, api_keys, projects restart identity cascade",
    );
    yield* query("insert into projects (token, name) values ('phc_s', 's')");
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'ci', '${yield* hashedKey(KEY)}')`,
    );
    yield* query(`insert into persons (id, project_id, root_distinct_id, root_generation, properties) values
      ('${ALICE}', 1, 'user-alice', 0, '{"email": "alice@shop.test", "name": "Alice Smith"}'),
      ('${BOB}', 1, 'user-bob', 0, '{"email": "bob@shop.test"}'),
      ('${CAROL}', 1, 'user-carol', 0, '{}')`);
    yield* query(`insert into person_distinct_ids (project_id, distinct_id, person_id) values
      (1, 'user-alice', '${ALICE}'),
      (1, 'user-bob', '${BOB}'),
      (1, 'alice@shop.test', '${CAROL}')`);
  }).pipe(Effect.provide(adminLayer)),
);

const routeLayer = Layer.merge(adminLayer, app.testApp);

layer(routeLayer, { excludeTestServices: true })("searching persons", (it) => {
  it.effect("filters by exact email", () =>
    Effect.gen(function* test() {
      expect(yield* found("email=bob@shop.test")).toEqual([BOB]);
      expect(yield* found("email=bob")).toEqual([]);
    }),
  );

  it.effect("reads an empty distinct_id as none", () =>
    Effect.gen(function* test() {
      expect((yield* found("distinct_id=")).toSorted()).toEqual(
        [ALICE, BOB, CAROL].toSorted(),
      );
      expect(yield* found("distinct_id=&search=smith")).toEqual([ALICE]);
      expect(yield* found("distinct_id=user-bob")).toEqual([BOB]);
    }),
  );

  it.effect(
    "matches part of an email, a name, a person id or a distinct id, ignoring case (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/hogql_queries/actor_strategies.py#L167-L192)",
    () =>
      Effect.gen(function* test() {
        expect(yield* found("search=SMITH")).toEqual([ALICE]);
        expect(yield* found("search=bob@shop")).toEqual([BOB]);
        expect(yield* found("search=0000000000b")).toEqual([BOB]);
        expect((yield* found("search=user-")).toSorted()).toEqual(
          [ALICE, BOB].toSorted(),
        );
        expect(yield* found("search=nobody")).toEqual([]);
        expect(yield* found("search=100%25")).toEqual([]);
      }),
  );

  it.effect(
    "finds only the person whose distinct id or id is the complete email or UUID searched (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/person.py#L695-L716, https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/person.py#L683)",
    () =>
      Effect.gen(function* test() {
        expect(yield* found("search=alice@shop.test")).toEqual([CAROL]);
        expect(yield* found(`search=${ALICE}`)).toEqual([ALICE]);
        expect(yield* found("search=bob@shop.test")).toEqual([BOB]);
      }),
  );

  it.effect(
    "says that a search Postgres stopped ran out of time",
    () =>
      Effect.gen(function* test() {
        const sql = yield* PgClient.PgClient;
        const locked = yield* Deferred.make<boolean>();
        const release = yield* Deferred.make<boolean>();
        const locker = yield* Effect.forkScoped(
          sql.withTransaction(
            Effect.andThen(
              sql`lock table persons in access exclusive mode`,
              Effect.andThen(
                Deferred.succeed(locked, true),
                Deferred.await(release),
              ),
            ),
          ),
        );
        yield* Deferred.await(locked);
        const { status, body } = yield* asked("search=nobody");
        expect({ status, body }).toMatchObject({
          status: 504,
          body: { code: "query_timeout" },
        });
        yield* Deferred.succeed(release, true);
        yield* Fiber.join(locker);
        expect(yield* found("search=nobody")).toEqual([]);
      }),
    20_000,
  );
});
