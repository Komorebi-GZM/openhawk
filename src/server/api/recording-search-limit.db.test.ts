import { expect } from "@effect/vitest";
import { ConfigProvider, Effect, Fiber, Redacted } from "effect";

import { postgresDatabase, requestPgLayer } from "../../db/database.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import {
  call,
  dialectSql,
  onEachDatabase,
  portableSql,
  TestDatabase,
} from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { personId, seedPerson, seedPersons } from "../testing/persons.ts";
import { addProject } from "../testing/projects.ts";
import { seedRecording } from "../testing/recordings.ts";
import { testDatabaseUrl } from "../testing/test-database.ts";

const TOKEN = "phc_a";
const KEY = "phx_recording_search_limit";
const PERSON = 1_000_000;
const IDS = 1000;
const SESSIONS = 100_000;
const OTHERS = 2_000_000;

const numbers = (last: number) =>
  `with recursive numbers(n) as (select 1
    union all select n + 1 from numbers where n < ${last})`;

const SEARCH = {
  type: "person",
  key: "distinct_id",
  operator: "icontains",
  value: "nobody",
};
const TWELVE = Array.from({ length: 12 }, () => SEARCH);

const seed = Effect.gen(function* () {
  yield* addProject(TOKEN, { settings: { test_account_filters: TWELVE } });
  yield* addKey(KEY);
  yield* seedPerson(PERSON, { ids: ["heavy-0"] });
  const link = `insert into person_distinct_ids
    (project_id, distinct_id, person_id, seq)`;
  const linked = `${numbers(IDS - 1)} select 1, 'heavy-' || n,
    p.id, 1000000 + n from numbers cross join persons p
    where p.id = '${personId(PERSON)}'`;
  yield* seedPersons(OTHERS, OTHERS + 100_000);
  const others = `select 1, root_distinct_id, id, pk from persons
    where pk >= ${OTHERS}`;
  for (const rows of [linked, others]) {
    yield* dialectSql({
      postgres: `${link} overriding system value ${rows}`,
      d1: `${link} ${rows}`,
    });
  }
  const record = `insert into session_recordings (project_id, session_id,
    distinct_id, first_timestamp, last_timestamp, first_received_at) ${numbers(SESSIONS)}
    select 1, 's-' || n, 'heavy-' || (n % ${IDS}),`;
  const start = new Date(Date.now() - 2 * 86_400_000).toISOString();
  yield* dialectSql({
    postgres: `${record} at, at, at from numbers cross join lateral (
      select timestamptz '${start}' + n * interval '1 second' as at) t`,
    d1: `${record} strftime('%Y-%m-%dT%H:%M:%fZ', '${start}', n || ' seconds'),
      strftime('%Y-%m-%dT%H:%M:%fZ', '${start}', n || ' seconds'),
      '${start}' from numbers`,
  });
  yield* portableSql("analyze");
});

const perRequest = Effect.gen(function* () {
  const current = yield* TestDatabase;
  if (current.dialect === "d1") {
    return current;
  }
  const url = yield* testDatabaseUrl.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  );
  return TestDatabase.of({
    ...current,
    layer: postgresDatabase(requestPgLayer(Redacted.value(url))),
  });
});

const timed = <Value, Failure, Needs>(
  effect: Effect.Effect<Value, Failure, Needs>,
) =>
  Effect.gen(function* () {
    const started = performance.now();
    const value = yield* effect;
    return { value, ms: performance.now() - started };
  });

onEachDatabase("A search of one person's 100,000 recordings", (it) => {
  it.effect(
    "stops with a clear answer, and leaves room for capture and the fold",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const database = yield* perRequest;
        const api = yield* foldedApi(bucketReplayStore(memoryBucket())).pipe(
          Effect.provideService(TestDatabase, database),
        );
        const search = api
          .call(
            `/api/projects/1/session_recordings/?${new URLSearchParams({
              operand: "OR",
              filter_test_accounts: "true",
              properties: JSON.stringify(TWELVE),
            }).toString()}`,
            { headers: { authorization: `Bearer ${KEY}` } },
          )
          .pipe(Effect.provideService(TestDatabase, database), timed);
        const searches = yield* Effect.forkChild(
          Effect.all([search, search, search], { concurrency: 3 }),
        );
        yield* Effect.sleep(500);
        const other = yield* timed(
          Effect.gen(function* () {
            const { status } = yield* api
              .call("/batch/", {
                method: "POST",
                body: JSON.stringify({
                  api_key: TOKEN,
                  batch: [{ event: "$identify", distinct_id: "new" }],
                }),
              })
              .pipe(Effect.provideService(TestDatabase, database));
            expect(status).toBe(200);
            yield* Effect.provide(api.fold, database.layer, { local: true });
          }),
        );
        expect(searches.pollUnsafe()).toBeUndefined();
        expect(
          yield* portableSql(
            "select distinct_id from person_distinct_ids where distinct_id = 'new'",
          ),
        ).toEqual([{ distinct_id: "new" }]);
        const answers = yield* Fiber.join(searches);
        const statuses = answers.map(({ value }) => value.status);
        const refused = statuses.filter((status) => status !== 504);
        expect(refused.length).toBeLessThan(2);
        expect(refused.every((status) => status === 429)).toBe(true);
        const stopped = answers.find(({ value }) => value.status === 504);
        expect(stopped?.value.body).toMatchObject({ code: "query_timeout" });
        expect(stopped?.value.text).toContain("too many recordings");
        const longest = Math.max(...answers.map(({ ms }) => ms));
        expect(longest).toBeLessThan(13_000);
        expect(other.ms).toBeLessThan(3000);
        expect(
          yield* dialectSql({
            postgres: `select pid from pg_stat_activity
              where state = 'active' and pid <> pg_backend_pid()
                and datname = current_database()
                and query like '%session_recordings%'`,
            d1: "select 1 where false",
          }),
        ).toEqual([]);
      }),
    180_000,
  );

  it.effect(
    "answers eight searches by ID at once, and a page's requests beside them",
    () =>
      Effect.gen(function* () {
        yield* addProject(TOKEN);
        yield* addKey(KEY);
        const people = [1, 2, 3, 4, 5, 6, 7, 8];
        for (const pk of people) {
          yield* seedPerson(pk, { ids: [`anon-${pk}`, `u${pk}`] });
          yield* seedRecording(`s-${pk}`, {
            distinctId: `anon-${pk}`,
            start: new Date(Date.now() - pk * 60_000).toISOString(),
          });
        }
        const database = yield* perRequest;
        const ask = (path: string, asked: Readonly<Record<string, string>>) =>
          call(
            `/api/projects/1/${path}/?${new URLSearchParams(asked).toString()}`,
            { headers: { authorization: `Bearer ${KEY}` } },
            {},
          ).pipe(Effect.provideService(TestDatabase, database));
        const list = (asked: Readonly<Record<string, string>>) =>
          ask("session_recordings", asked);
        const agent = people.map((pk) =>
          list({ distinct_ids: JSON.stringify([`u${pk}`]) }),
        );
        const page = [
          list({ distinct_ids: '["u1"]' }),
          list({ properties: JSON.stringify([{ ...SEARCH, value: "u1" }]) }),
          list({ person_uuid: personId(1) }),
          ask("persons", { search: "u1" }),
          list({}),
        ];
        const alone = yield* Effect.all(agent, { concurrency: "unbounded" });
        expect(alone.map(({ status }) => status)).toEqual(
          people.map(() => 200),
        );
        for (const [at, { body }] of alone.entries()) {
          expect(body).toMatchObject({ results: [{ id: `s-${at + 1}` }] });
        }
        const filtered = yield* Effect.all(
          Array.from({ length: 20 }, () =>
            list({
              properties: JSON.stringify([
                { ...SEARCH, operator: "exact", value: "u1" },
              ]),
            }),
          ),
          { concurrency: "unbounded" },
        );
        for (const { status, body } of filtered) {
          expect(status).toBe(200);
          expect(body).toMatchObject({ results: [{ id: "s-1" }] });
        }
        const together = yield* Effect.all([...agent, ...page], {
          concurrency: "unbounded",
        });
        expect(together.map(({ status }) => status)).toEqual(
          [...agent, ...page].map(() => 200),
        );
      }),
    30_000,
  );
});
