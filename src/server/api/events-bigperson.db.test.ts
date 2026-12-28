import { createHash } from "node:crypto";

import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { BuildWriter } from "../storage/identity-build.ts";
import { identityState, joinable } from "../storage/identity-log.ts";
import { publishIdentityBuild } from "../storage/identity-publisher.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { inArchive, withLake } from "../testing/identity-build-db.ts";
import {
  localIdentityCatalog,
  resetIdentityBuilds,
} from "../testing/identity-build.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { hashedKey } from "../testing/keys.ts";
import {
  call as request,
  event,
  query,
  sinkLayer,
  write as send,
} from "../testing/persons-fixture.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";

const IDS = 25_000;
const MERGED = 10_000;
const PERSON_P = "00000000-0000-4000-8000-0000000000b1";
const PERSON_Q = "00000000-0000-4000-8000-0000000000b2";
const PERSON_M = "00000000-0000-4000-8000-0000000000b3";
const PERSON_R = "00000000-0000-4000-8000-0000000000b4";
const md5 = (index: number) =>
  createHash("md5").update(String(index)).digest("hex");
const EVER = "1970-01-01T00:00:00Z";
const OLD = new Date(Date.now() - 3_600_000).toISOString();

const call = (...args: Parameters<typeof request>) =>
  withIssueArchive(request(...args));
const write = (batch: Parameters<typeof send>[0]) =>
  send(batch, { replay: true }).pipe(Effect.provide(sinkLayer));

const record = (index: number, distinctId: string): StreamRecord => ({
  project_id: 1,
  uuid: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
  event: "$pageview",
  distinct_id: distinctId,
  properties: "{}",
  timestamp: new Date(Date.now() - index * 60_000).toISOString(),
  received_at: OLD,
  session_id: null,
  fingerprint: null,
  kind: "event",
  request_index: index,
});

const seed = (id: string, prefix: string, ids = IDS) =>
  Effect.gen(function* seedPerson() {
    yield* query(
      `insert into persons (id, project_id, properties, root_distinct_id, root_generation, is_identified)
       values ('${id}', 1, '{"email": "${prefix}@example.com"}', '${prefix}-0', 0, true)`,
    );
    yield* query(
      `insert into person_distinct_ids (project_id, distinct_id, person_id)
       select 1, '${prefix}-' || i, '${id}' from generate_series(0, ${ids - 1}) i`,
    );
  });

const publish = (writer: BuildWriter) =>
  Effect.gen(function* publishAll() {
    for (let round = 0; round < 20; round += 1) {
      const result = yield* inArchive(
        withLake((lake) => publishIdentityBuild(1, writer, lake)),
      );
      if (result.kind === "current") {
        return;
      }
    }
  });
const withCatalog = <Value, Failure, Needs>(
  body: (writer: BuildWriter) => Effect.Effect<Value, Failure, Needs>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const catalog = localIdentityCatalog();
      catalog.install();
      return catalog;
    }),
    (catalog) => Effect.flatMap(catalog.writer(), body),
    (catalog) =>
      Effect.sync(() => {
        catalog.uninstall();
      }),
  );

const Listing = Schema.Struct({
  next: Schema.NullOr(Schema.String),
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const listed = (path: string) =>
  Effect.gen(function* list() {
    const { status, body } = yield* call(path);
    expect(status, `${path} ${JSON.stringify(body)}`).toBe(200);
    return Schema.decodeUnknownSync(Listing)(body);
  });
const relative = (link: string) => link.replace(/^.*\/api\/projects/u, "");

beforeEach(() =>
  Effect.gen(function* reset() {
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
  }).pipe(Effect.provide(adminLayer)),
);

const routeLayer = Layer.merge(adminLayer, testApp);

layer(routeLayer, { excludeTestServices: true })((it) => {
  describe("a person with 25k distinct ids", () => {
    it.effect(
      "lists the person's events by person_key, paged, with no cap, eventually consistent",
      () =>
        withCatalog((writer) =>
          Effect.gen(function* test() {
            yield* seed(PERSON_P, "u");
            sentRows.push(
              record(1, "u-0"),
              record(2, "u-12345"),
              record(3, `u-${IDS - 1}`),
              record(4, "stranger"),
            );
            yield* query(
              `insert into persons (id, project_id, properties, root_distinct_id, root_generation)
               values ('${PERSON_M}', 1, '{}', 'm-0', 0)`,
            );
            yield* query(
              `insert into person_distinct_ids (project_id, distinct_id, person_id)
               select 1, 'm-' || i || '-' || md5(i::text), '${PERSON_M}' from generate_series(0, 1499) i`,
            );
            sentRows.push(record(6, `m-7-${md5(7)}`));
            const mid = `/1/events/?person_id=2&after=${EVER}`;
            expect(joinable(yield* identityState(1))).toBe(false);
            expect((yield* call(mid)).status).toBe(503);
            yield* publish(writer);
            expect(joinable(yield* identityState(1))).toBe(true);
            expect((yield* listed(mid)).results.map((row) => row.id)).toEqual([
              record(6, "").uuid,
            ]);
            const base = `/1/events/?person_id=1&after=${EVER}`;
            const all = yield* listed(base);
            expect(all.results.map((row) => row.id)).toEqual(
              [1, 2, 3].map((index) => record(index, "").uuid),
            );
            const first = yield* listed(`${base}&limit=2`);
            expect(first.results).toHaveLength(2);
            expect(first.next).not.toBeNull();
            const second = yield* listed(relative(first.next ?? ""));
            expect(second.results.map((row) => row.id)).toEqual([
              record(3, "").uuid,
            ]);
            yield* query(
              `insert into persons (id, project_id, properties, root_distinct_id, root_generation)
               values ('${PERSON_R}', 1, '{}', 'x', 0)`,
            );
            yield* query(
              `insert into person_distinct_ids (project_id, distinct_id, person_id) values (1, 'x', '${PERSON_R}')`,
            );
            sentRows.push(record(7, "x"));
            expect(
              (yield* call(`/1/persons/${PERSON_R}/`, { method: "DELETE" }))
                .status,
            ).toBe(202);
            yield* query(
              `insert into person_distinct_ids (project_id, distinct_id, person_id) values (1, 'x', '${PERSON_P}')`,
            );
            sentRows.push({
              ...record(8, "x"),
              received_at: new Date(Date.now() + 1000).toISOString(),
            });
            expect((yield* listed(base)).results.map((row) => row.id)).toEqual(
              [1, 2, 3, 8].map((index) => record(index, "").uuid),
            );
            yield* publish(writer);
            expect((yield* listed(base)).results.map((row) => row.id)).toEqual(
              [1, 2, 3, 8].map((index) => record(index, "").uuid),
            );
            yield* seed(PERSON_Q, "v");
            sentRows.push(record(5, `v-${IDS - 1}`));
            yield* query(
              `update person_distinct_ids set person_id = '${PERSON_P}' where person_id = '${PERSON_Q}'`,
            );
            yield* query(`delete from persons where id = '${PERSON_Q}'`);
            expect((yield* listed(base)).results.map((row) => row.id)).toEqual(
              [1, 2, 3, 8].map((index) => record(index, "").uuid),
            );
            yield* query(
              "insert into basin_erasure (project_id, distinct_id, cutoff_received_at) values (1, 'u-12345', now())",
            );
            expect((yield* listed(base)).results.map((row) => row.id)).toEqual(
              [1, 3, 8].map((index) => record(index, "").uuid),
            );
            yield* publish(writer);
            expect((yield* listed(base)).results.map((row) => row.id)).toEqual(
              [1, 3, 5, 8].map((index) => record(index, "").uuid),
            );
          }),
        ),
      300_000,
    );

    it.effect(
      "merges a person with 10,000 ids into one with 25k in one fold page and reads every id",
      () =>
        Effect.gen(function* test() {
          yield* seed(PERSON_P, "u");
          yield* seed(PERSON_Q, "v", MERGED);
          const outbox = Effect.map(
            query<{ total: number }>(
              "select count(*)::int as total from basin_identity_outbox",
            ),
            (rows) => rows[0]?.total ?? 0,
          );
          const seeded = yield* outbox;
          let started = Date.now();
          yield* write([event("$merge_dangerously", "u-0", { alias: "v-0" })]);
          yield* Effect.logInfo(
            `merge of ${MERGED} into ${IDS} ids: ${Date.now() - started} ms, outbox +${(yield* outbox) - seeded}`,
          );
          const merged = yield* outbox;
          started = Date.now();
          yield* write([event("$set", "u-0", { $set: { plan: "pro" } })]);
          yield* Effect.logInfo(
            `$set on the ${IDS + MERGED}-id person: ${Date.now() - started} ms, outbox +${(yield* outbox) - merged}`,
          );
          const [moved] = yield* query<{ total: number; persons: number }>(
            `select count(*)::int as total, count(distinct person_id)::int as persons from person_distinct_ids where project_id = 1`,
          );
          expect(moved).toEqual({ total: IDS + MERGED, persons: 1 });
          const [survivor] = yield* query<{ id: string }>(
            "select person_id::text as id from person_distinct_ids where distinct_id = 'v-9999'",
          );
          expect(survivor?.id).toBe(PERSON_P);
          const { status, body } = yield* call(`/1/persons/${PERSON_P}/`);
          expect(status).toBe(200);
          const person = Schema.decodeUnknownSync(
            Schema.Struct({ distinct_ids: Schema.Array(Schema.String) }),
          )(body);
          expect(person.distinct_ids).toHaveLength(IDS + MERGED);
          expect(new Set(person.distinct_ids).size).toBe(IDS + MERGED);
          const byAlias = yield* listed(
            `/1/persons/?distinct_id=v-${MERGED - 1}`,
          );
          expect(byAlias.results.map((row) => row.id)).toEqual([PERSON_P]);
          expect((yield* call(`/1/persons/${PERSON_Q}/`)).status).toBe(404);
        }),
      300_000,
    );
  });
});
