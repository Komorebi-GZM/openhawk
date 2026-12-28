import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";

const KEY = "phx_recording_search_key";
const ANA = "00000000-0000-4000-8000-0000000000c1";
const BOB = "00000000-0000-4000-8000-0000000000c2";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const decodeListing = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        start_url: Schema.NullOr(Schema.String),
        console_error_count: Schema.NullOr(Schema.Finite),
      }),
    ),
  }),
);

const ask = (asked: Readonly<Record<string, unknown>>) =>
  app.call(
    `/api/projects/1/session_recordings/?${new URLSearchParams({
      date_from: "1970-01-01",
      ...Object.fromEntries(
        Object.entries(asked).map(([name, value]) => [
          name,
          typeof value === "string" ? value : JSON.stringify(value),
        ]),
      ),
    }).toString()}`,
    { headers: { authorization: `Bearer ${KEY}` } },
    { database: adminLayer },
  );

const listed = (...properties: readonly unknown[]) =>
  Effect.map(ask({ properties }), ({ status, body }) => {
    expect(status, JSON.stringify(properties)).toBe(200);
    return decodeListing(body).results;
  });

const ids = (...properties: readonly unknown[]) =>
  Effect.map(listed(...properties), (results) =>
    results.map((each) => each.id),
  );

const person = (key: string, value: string, operator = "icontains") => ({
  type: "person",
  key,
  value,
  operator,
});

const visited = (value: string) => ({
  type: "recording",
  key: "visited_page",
  operator: "icontains",
  value,
});

const either = (asked: Readonly<Record<string, unknown>>, operand = "OR") =>
  Effect.map(ask({ operand, ...asked }), ({ status, body }) => {
    expect(status, JSON.stringify(asked)).toBe(200);
    return decodeListing(body).results.map(({ id }) => id);
  });

const recording = (session: string, distinctId: string, daysAgo: number) =>
  `insert into session_recordings
    (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
  values (1, '${session}', '${distinctId}',
    now() - interval '${daysAgo} days',
    now() - interval '${daysAgo} days' + interval '90 seconds', now())`;

const block = (
  session: string,
  secondsIn: number,
  url: string | null,
  errors: number,
) =>
  `insert into session_recording_blocks (project_id, session_id, uuid, object_key,
      start_time, first_url, click_count, keypress_count,
      mouse_activity_count, console_log_count, console_warn_count,
      console_error_count, active_milliseconds, event_count,
      size, snapshot_source, snapshot_library)
    values (1, '${session}', gen_random_uuid(), 'p/1/s/${session}/fixture',
      now() + interval '${secondsIn} seconds',
      ${url === null ? "null" : `'${url}'`},
      0, 0, 0, 0, 0, ${errors}, 0, 1, 10, 'web', 'posthog-js')`;

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate person_distinct_ids, persons, session_recordings, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_search', 'one'), ('phc_search_other', 'two')",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'one', '${yield* hashedKey(KEY)}')`,
    );
    yield* query(
      `insert into persons (id, project_id, root_distinct_id, root_generation, properties) values
        ('${ANA}', 1, 'ana', 0, '{"email": "ana@example.com"}'),
        ('${BOB}', 1, 'bob', 0, '{"name": "Bob 100%"}')`,
    );
    yield* query(
      `insert into person_distinct_ids (project_id, distinct_id, person_id) values
        (1, 'ana', '${ANA}'), (1, 'ana-phone', '${ANA}'), (1, 'bob', '${BOB}')`,
    );
    for (const statement of [
      recording("recent", "ana", 0),
      recording("phone", "ana-phone", 1),
      recording("bob", "bob", 2),
      recording("old", "carol", 10),
      block("old", 0, null, 1),
      block("old", 10, "https://shop.test/Checkout", 2),
      block("old", 20, "https://shop.test/later", 0),
      `insert into session_recordings (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
        values (2, 'theirs', 'ana', now(), now(), now())`,
    ]) {
      yield* query(statement);
    }
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })((it) => {
  describe("GET /api/projects/{id}/session_recordings/?properties=", () => {
    it.effect(
      "finds recordings by the person's properties and the pages visited",
      () =>
        Effect.gen(function* test() {
          expect(yield* ids(person("email", "ANA@example"))).toEqual([
            "recent",
            "phone",
          ]);
          expect(yield* ids(person("name", "Bob 100%", "exact"))).toEqual([
            "bob",
          ]);
          expect(yield* listed(visited("checkout"))).toEqual([
            {
              id: "old",
              start_url: "https://shop.test/Checkout",
              console_error_count: 3,
            },
          ]);
          expect(yield* ids(person("email", "ana"), visited("shop"))).toEqual(
            [],
          );
          expect(
            yield* ids({ ...visited(""), operator: "exact", value: [] }),
          ).toEqual(["recent", "phone", "bob", "old"]);
          expect(yield* ids()).toEqual(["recent", "phone", "bob", "old"]);
        }),
    );

    it.effect("combines properties with a distinct ID", () =>
      Effect.gen(function* test() {
        const { body } = yield* ask({
          properties: [person("email", "ana")],
          distinct_ids: ["ana-phone"],
        });
        expect(decodeListing(body).results.map(({ id }) => id)).toEqual([
          "recent",
          "phone",
        ]);
      }),
    );

    it.effect(
      "matches any property or event with OR, within the other parameters",
      () =>
        Effect.gen(function* test() {
          const mixed = [person("name", "bob"), visited("checkout")];
          expect(yield* either({ properties: mixed })).toEqual(["bob", "old"]);
          expect(yield* either({ properties: mixed }, "AND")).toEqual([]);
          expect(
            yield* either({
              properties: [person("name", "bob"), person("email", "ana")],
            }),
          ).toEqual(["recent", "phone", "bob"]);
          expect(
            yield* either({
              properties: [visited("later"), visited("nowhere")],
            }),
          ).toEqual(["old"]);
          expect(
            yield* either({
              properties: [person("distinct_id", "PHONE"), visited("later")],
            }),
          ).toEqual(["recent", "phone", "old"]);
          expect(
            yield* either({ properties: mixed, distinct_ids: ["carol"] }),
          ).toEqual(["old"]);
          expect(
            yield* either({ properties: mixed, person_uuid: BOB }),
          ).toEqual(["bob"]);
          expect(
            yield* either({ properties: mixed, date_from: "-5d" }),
          ).toEqual(["bob"]);
          expect(
            yield* either({ properties: mixed, session_ids: ["old", "phone"] }),
          ).toEqual(["old"]);
        }),
    );

    it.effect("refuses filters it can't apply", () =>
      Effect.gen(function* test() {
        for (const asked of [
          { properties: "nope" },
          { properties: [{ type: "event", key: "$browser", value: "x" }] },
          { properties: [{ type: "recording", key: "click_count", value: 1 }] },
          { properties: [{ key: "email", value: "ana" }] },
          { properties: [person("email", "(", "regex")] },
        ]) {
          const { status, body } = yield* ask(asked);
          expect(status, JSON.stringify(asked)).toBe(400);
          expect(body).toMatchObject({ type: "validation_error" });
        }
      }),
    );
  });
});
