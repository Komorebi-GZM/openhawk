import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { freshQueryCache } from "../hawkql/execute.ts";
import { identityState, joinable } from "../storage/identity-log.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import {
  publish,
  seedMerged,
  withCatalog,
} from "../testing/identity-build-db.ts";
import { resetIdentityBuilds } from "../testing/identity-build.ts";
import {
  ANON,
  bucket,
  call,
  event,
  personIdOf,
  query,
  resetPersons,
  sinkLayer,
  write,
} from "../testing/persons-fixture.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";
import { withSqlArchive } from "../testing/sql-archive.ts";

const replays = bucketReplayStore(bucket);
const Rows = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.Unknown)),
});
const decodeRows = Schema.decodeUnknownSync(Rows);

beforeEach(() =>
  Effect.gen(function* () {
    resetSentRows();
    resetIdentityBuilds();
    yield* query("truncate basin_identity_outbox, basin_identity_state").pipe(
      Effect.provide(adminLayer),
    );
    yield* resetPersons;
  }),
);

const sqlReader = () => {
  const queryCache = freshQueryCache();
  return (text: string) =>
    Effect.gen(function* () {
      const answer = yield* withSqlArchive(
        app.call(
          "/api/projects/1/query/",
          {
            method: "POST",
            headers: { authorization: "Bearer phx_test_key" },
            body: JSON.stringify({
              query: { kind: "HogQLQuery", query: text },
            }),
          },
          { database: adminLayer, replays, queryCache },
        ),
        sentRows,
      );
      expect(answer.status, answer.text).toBe(200);
      return decodeRows(answer.body).results;
    });
};

const PEOPLE =
  "select distinct_id, person_id from events order by distinct_id, person_id";

const erasure = Effect.gen(function* test() {
  const read = sqlReader();
  const erased = yield* personIdOf("user-1");
  const other = yield* personIdOf("user-2");
  expect(yield* read(PEOPLE)).toEqual([
    [ANON, erased],
    ["user-1", erased],
    ["user-1", erased],
    ["user-2", other],
  ]);
  expect(
    yield* read(`select count() from events where person_id = '${erased}'`),
  ).toEqual([[3]]);

  const deleted = yield* call(`/1/persons/${erased}/?delete_events=true`, {
    method: "DELETE",
  });
  expect(deleted.status).toBe(202);
  expect(yield* read(PEOPLE)).toEqual([["user-2", other]]);
  expect(
    yield* read(
      `select count() from events where distinct_id in ('${ANON}', 'user-1')`,
    ),
  ).toEqual([[0]]);
  expect((yield* call(`/1/persons/${erased}/`)).status).toBe(404);

  const now = new Date().toISOString();
  yield* write([
    { ...event("comeback", "user-1"), timestamp: now, receivedAt: now },
  ]).pipe(Effect.provide(sinkLayer));
  const after = yield* read(PEOPLE);
  const created = yield* personIdOf("user-1");
  expect(created).not.toBe(erased);
  expect(after).toEqual([
    ["user-1", created],
    ["user-2", other],
  ]);
  expect(
    yield* read(`select count() from events where person_id = '${created}'`),
  ).toEqual([[1]]);
});

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "an erased person through HawkQL",
  (it) => {
    it.effect(
      "hides the person's events and person_id, and gives a later event a new person",
      () => erasure,
    );

    it.effect(
      "serves bounded reads after 501 erased retries and two receipt rotations",
      () =>
        Effect.gen(function* manyRetries() {
          const originals = Array.from({ length: 501 }, () =>
            event("old_visit", "user-1"),
          );
          const send = (batch: typeof originals) =>
            write(batch).pipe(Effect.provide(sinkLayer));
          yield* send(originals);
          const read = sqlReader();
          const before = "select count() from events where event = 'old_visit'";
          expect(yield* read(before)).toEqual([[501]]);
          const person = yield* personIdOf("user-1");
          const deleted = yield* call(
            `/1/persons/${person}/?delete_events=true`,
            {
              method: "DELETE",
            },
          );
          expect(deleted.status).toBe(202);
          const receivedAt = new Date(Date.now() + 1000).toISOString();
          const retries = (timestamp: string) =>
            Array.from(originals, (original) => ({
              ...original,
              timestamp,
              receivedAt,
            }));
          yield* send(retries("2026-12-08T12:00:00.000Z"));
          expect(
            yield* query(
              "select count(*)::int as total from basin_hidden_receipts where project_id = 1",
            ),
          ).toEqual([{ total: 501 }]);
          expect(yield* read(before)).toEqual([[0]]);
          for (let slot = 0; slot < 2; slot += 1) {
            yield* query(
              "update basin_receipt_window set rotated_at = now() - interval '8 days'",
            );
            expect(
              yield* query("select openhawk_rotate_receipts(false) as rotated"),
            ).toEqual([{ rotated: true }]);
          }
          expect(
            yield* query(
              "select count(*)::int as total from basin_receipts where project_id = 1",
            ),
          ).toEqual([{ total: 0 }]);
          const timestamp = "2026-12-09T12:00:00.000Z";
          yield* send([
            ...retries(timestamp),
            { ...event("new_visit", "user-1"), timestamp, receivedAt },
          ]);
          expect(
            yield* read(
              "select event, count() from events where timestamp >= '2026-12-09' and event in ('old_visit', 'new_visit') group by event",
            ),
          ).toEqual([["new_visit", 1]]);
        }),
    );

    it.effect(
      "does the same on a project read through its identity build",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(2100);
            yield* publish(writer);
            expect(joinable(yield* identityState(1))).toBe(true);
            yield* erasure;
          }),
        ),
    );
  },
);
