import { PgClient } from "@effect/sql-pg";
import { beforeAll, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer, SEED_TIMEOUT_MS } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { archiveCall } from "../testing/archive-events.ts";
import { hashedKey } from "../testing/keys.ts";
import { sinkLayer } from "../testing/persons-fixture.ts";
import { resetSentRows } from "../testing/projected-stream.ts";

const KEYS = { 1: "phx_isolation_one", 2: "phx_isolation_two" } as const;
const TOKENS = { 1: "phc_isolation_one", 2: "phc_isolation_two" } as const;
const SHARED = "shared-user";
const EMAIL = "shared@example.com";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

let counter = 0;
const event = (
  project: 1 | 2,
  name: string,
  distinctId: string,
  properties: Record<string, unknown>,
): IngestEvent => {
  counter += 1;
  return {
    token: TOKENS[project],
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: name,
    distinctId,
    properties,
    timestamp: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
  };
};

const both = (project: 1 | 2) => [
  event(project, "$identify", SHARED, {
    $set: { email: EMAIL, name: "Shared Person", project },
  }),
  event(project, "$exception", SHARED, {
    $exception_list: [{ type: "Error", value: `broke in ${project}` }],
    $exception_fingerprint: "shared-crash",
  }),
];

const send = (
  project: 1 | 2,
  path: string,
  init: { readonly method?: "POST"; readonly body?: unknown } = {},
) =>
  Effect.map(
    archiveCall(
      `/api/projects/1${path}`,
      {
        ...(init.method === undefined ? {} : { method: init.method }),
        headers: { authorization: `Bearer ${KEYS[project]}` },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      { database: adminLayer },
    ),
    ({ status, body }) => ({ status, body }),
  );

const ok = (path: string) =>
  Effect.map(send(1, path), ({ status, body }) => {
    expect(status, path).toBe(200);
    return body;
  });

const PersonList = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      distinct_ids: Schema.Array(Schema.String),
      properties: Schema.Struct({ project: Schema.Finite }),
    }),
  ),
});
const IssueList = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const personsAt = (path: string) =>
  Effect.map(ok(path), (body) =>
    Schema.decodeUnknownSync(PersonList)(body).results.map(
      ({ id, properties }) => ({ id, project: properties.project }),
    ),
  );

const idIn = (table: "persons" | "error_issues", project: 1 | 2) =>
  Effect.map(
    query<{ id: string }>(
      `select id::text as id from ${table} where project_id = ${project}`,
    ),
    (rows) => rows.map(({ id }) => id),
  );

beforeAll(
  () =>
    Effect.gen(function* seed() {
      resetSentRows();
      yield* query(
        "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, error_issues, api_keys, projects restart identity cascade",
      );
      yield* query(
        `insert into projects (token, name) values ('${TOKENS[1]}', 'one'), ('${TOKENS[2]}', 'two')`,
      );
      for (const project of [1, 2] as const) {
        yield* query(
          `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[${project}], 'key', '${yield* hashedKey(KEYS[project])}')`,
        );
      }
      const sink = yield* EventSink;
      yield* sink.write([...both(1), ...both(2)]);
      yield* sink.write([
        event(2, "$pageview", "only-in-two", {
          $set: { email: "two@example.com", project: 2 },
        }),
      ]);
    }).pipe(
      Effect.provide(Layer.mergeAll(adminLayer, sinkLayer, WebCryptoLayer)),
    ),
  SEED_TIMEOUT_MS,
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })((it) => {
  describe("another project's persons and issues", () => {
    it.effect("never appear in the persons list, its count or lookups", () =>
      Effect.gen(function* test() {
        const [mine] = yield* idIn("persons", 1);
        const theirs = yield* idIn("persons", 2);
        expect(mine).toBeDefined();
        expect(theirs).toHaveLength(2);
        const own = [{ id: mine, project: 1 }];
        expect(yield* personsAt("/persons/")).toEqual(own);
        expect(yield* ok("/persons/?include_total=true")).toMatchObject({
          count: 1,
        });
        for (const filter of [
          `distinct_id=${SHARED}`,
          `email=${EMAIL}`,
          `search=${EMAIL}`,
          "search=Shared",
          "search=example.com",
        ]) {
          expect(yield* personsAt(`/persons/?${filter}`), filter).toEqual(own);
        }
        for (const id of theirs) {
          expect(yield* personsAt(`/persons/?search=${id}`)).toEqual([]);
        }
        expect(yield* personsAt("/persons/?distinct_id=only-in-two")).toEqual(
          [],
        );
        for (const id of theirs) {
          expect((yield* send(1, `/persons/${id}/`)).status).toBe(404);
        }
        const [other] = theirs;
        yield* query(
          `update persons set properties = properties || '{"name": "met ${other ?? ""}"}' where project_id = 1`,
        );
        expect(yield* personsAt(`/persons/?search=${other ?? ""}`)).toEqual(
          own,
        );
      }),
    );

    it.effect("never appear in the issues list or issue lookups", () =>
      Effect.gen(function* test() {
        const mine = yield* idIn("error_issues", 1);
        const [theirs] = yield* idIn("error_issues", 2);
        expect(mine).toHaveLength(1);
        expect(theirs).toBeDefined();
        const body = yield* ok("/error_tracking/issues/");
        expect(
          Schema.decodeUnknownSync(IssueList)(body).results.map(({ id }) => id),
        ).toEqual(mine);
        const found = yield* send(1, "/error_tracking/query/issues/", {
          method: "POST",
          body: { status: "all", dateRange: { date_from: "all" } },
        });
        expect(found).toMatchObject({
          status: 200,
          body: {
            results: [{ id: mine[0], aggregations: { occurrences: 1 } }],
          },
        });
        const opened = yield* send(1, "/error_tracking/query/issue/", {
          method: "POST",
          body: { issueId: theirs },
        });
        expect(opened.status).toBe(404);
        expect(
          (yield* send(1, `/error_tracking/issues/${theirs ?? ""}/`)).status,
        ).toBe(404);
      }),
    );

    it.effect("are refused to a key of the other project", () =>
      Effect.gen(function* test() {
        expect((yield* send(2, "/persons/")).status).toBe(403);
        expect((yield* send(2, "/error_tracking/issues/")).status).toBe(403);
      }),
    );
  });
});
