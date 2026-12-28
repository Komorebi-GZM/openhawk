import { PgClient } from "@effect/sql-pg";
import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { identityState, joinable } from "../storage/identity-log.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { archiveRow } from "../testing/archive-events.ts";
import {
  publish,
  seedMerged,
  withCatalog,
} from "../testing/identity-build-db.ts";
import { resetIdentityBuilds } from "../testing/identity-build.ts";
import { hashedKey } from "../testing/keys.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";
import { withSqlArchive } from "../testing/sql-archive.ts";

const KEY = "phx_retention_floor";
const EVER = "1970-01-01T00:00:00Z";
const DAY_MS = 86_400_000;

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const uuidOf = (index: number) =>
  `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;

const daysAgo = (index: number, days: number, name = "$pageview") => ({
  ...archiveRow(
    index,
    name,
    new Date(Date.now() - days * DAY_MS).toISOString(),
    JSON.stringify(
      name === "$exception"
        ? {
            $exception_fingerprint: "paging",
            $exception_list: [{ type: "Error", value: `${days} days ago` }],
          }
        : {},
    ),
  ),
  received_at: new Date(Date.now() - days * DAY_MS).toISOString(),
});

const EXPIRED = 1;
const KEPT = 2;
const EXPIRED_CRASH = 3;
const KEPT_CRASH = 4;

const send = (path: string, init: { method?: "POST"; body?: unknown } = {}) =>
  Effect.map(
    withSqlArchive(
      app.call(
        `/api/projects/1${path}`,
        {
          ...(init.method === undefined ? {} : { method: init.method }),
          headers: { authorization: `Bearer ${KEY}` },
          ...(init.body === undefined
            ? {}
            : { body: JSON.stringify(init.body) }),
        },
        { database: adminLayer },
      ),
      sentRows,
    ),
    (answer) => {
      expect(answer.status, `${path} ${answer.text}`).toBe(200);
      return answer.body;
    },
  );

const Listing = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const Issues = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      description: Schema.NullOr(Schema.String),
      aggregations: Schema.Struct({ occurrences: Schema.Finite }),
      first_seen: Schema.String,
    }),
  ),
});
const Sql = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.Unknown)),
});

const listed = Effect.map(send(`/events/?after=${EVER}`), (body) =>
  Schema.decodeUnknownSync(Listing)(body).results.map(({ id }) => id),
);
const selected = Effect.map(
  send("/query/", {
    method: "POST",
    body: {
      query: {
        kind: "HogQLQuery",
        query: "select uuid from events order by uuid",
      },
    },
  }),
  (body) => Schema.decodeUnknownSync(Sql)(body).results.flat(),
);
const issues = Effect.map(
  send("/error_tracking/query/issues/", {
    method: "POST",
    body: { dateRange: { date_from: "-60d" } },
  }),
  (body) =>
    Schema.decodeUnknownSync(Issues)(body).results.map(
      ({ description, aggregations, first_seen }) => ({
        description,
        occurrences: aggregations.occurrences,
        first_seen: first_seen.slice(0, 10),
      }),
    ),
);

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    resetIdentityBuilds();
    yield* query(
      "truncate basin_erasure, basin_retention, error_issues, person_distinct_ids, persons, api_keys, basin_identity_outbox, basin_identity_state, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_retention', 'one')",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'one', '${yield* hashedKey(KEY)}')`,
    );
    yield* query(
      "insert into error_issues (project_id, fingerprint, description, first_seen, last_seen) values (1, 'paging', '40 days ago', now() - interval '40 days', now())",
    );
    sentRows.push(
      daysAgo(EXPIRED, 40),
      daysAgo(KEPT, 20),
      daysAgo(EXPIRED_CRASH, 40, "$exception"),
      daysAgo(KEPT_CRASH, 20, "$exception"),
    );
  }).pipe(Effect.provide(adminLayer)),
);

const keptOnly = Effect.gen(function* () {
  const kept = [uuidOf(KEPT), uuidOf(KEPT_CRASH)];
  expect((yield* listed).toSorted()).toEqual(kept);
  expect(yield* selected).toEqual(kept);
  expect(yield* issues).toEqual([
    {
      description: "20 days ago",
      occurrences: 1,
      first_seen: new Date(Date.now() - 40 * DAY_MS).toISOString().slice(0, 10),
    },
  ]);
});

const joined = (floor: string) =>
  withCatalog((_catalog, writer) =>
    Effect.gen(function* test() {
      yield* seedMerged(2100);
      yield* publish(writer);
      expect(joinable(yield* identityState(1))).toBe(true);
      yield* query(floor);
      yield* keptOnly;
    }),
  );

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })((it) => {
  describe("events past the project's retention floor", () => {
    it.effect("are all visible while the project keeps them", () =>
      Effect.gen(function* test() {
        const all = [EXPIRED, KEPT, EXPIRED_CRASH, KEPT_CRASH].map((index) =>
          uuidOf(index),
        );
        expect((yield* listed).toSorted()).toEqual(all);
        expect(yield* selected).toEqual(all);
        expect((yield* issues)[0]).toMatchObject({
          description: "40 days ago",
          occurrences: 2,
        });
      }),
    );

    it.effect(
      "stay hidden from the events list, SQL and issues once older than the retention period",
      () =>
        Effect.gen(function* test() {
          yield* query("update projects set event_retention_days = 30");
          yield* keptOnly;
        }),
    );

    it.effect(
      "stay hidden behind the purge watermark even when the retention period is longer",
      () =>
        Effect.gen(function* test() {
          yield* query(
            "insert into basin_retention (project_id, expired_before) values (1, now() - interval '30 days')",
          );
          yield* keptOnly;
        }),
    );
  });

  describe("on a project read through its identity build, events past the floor", () => {
    it.effect("stay hidden once older than the retention period", () =>
      joined("update projects set event_retention_days = 30"),
    );

    it.effect("stay hidden behind the purge watermark", () =>
      joined(
        "insert into basin_retention (project_id, expired_before) values (1, now() - interval '30 days')",
      ),
    );
  });
});
