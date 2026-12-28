import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import {
  clocksMovedOn,
  inArchive,
  withLake,
} from "../testing/identity-build-db.ts";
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
import { resetSentRows } from "../testing/projected-stream.ts";
import { readEvents } from "./basin-reader.ts";
import type { BuildWriter } from "./identity-build.ts";
import { DELTA_KEY_LIMIT, identityState, joinable } from "./identity-log.ts";
import { publishIdentityBuild } from "./identity-publisher.ts";

const call = (...args: Parameters<typeof request>) =>
  withIssueArchive(request(...args));
const write = (batch: readonly IngestEvent[]) =>
  send(batch, { replay: true }).pipe(Effect.provide(sinkLayer));
const fresh = (item: IngestEvent): IngestEvent => ({
  ...item,
  timestamp: new Date(Date.now() - 1000).toISOString(),
  receivedAt: new Date(Date.now() + 1).toISOString(),
});

const reset = Effect.gen(function* resetTest() {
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
});
beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

const publish = (writer: BuildWriter) =>
  Effect.gen(function* publishAll() {
    for (let round = 0; round < 10; round += 1) {
      const result = yield* inArchive(
        withLake((lake) => publishIdentityBuild(1, writer, lake)),
      );
      if (result.kind === "current" || result.kind === "pending") {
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
const read = (text: string) => inArchive(readEvents(1, text));
const ownerId = (distinctId: string) =>
  Effect.map(
    query<{ id: string }>(
      `select person_id::text as id from person_distinct_ids where project_id = 1 and distinct_id = '${distinctId}'`,
    ),
    (rows) => rows[0]?.id,
  );
const seedMerged = (count: number) =>
  Effect.gen(function* seed() {
    yield* query(`
      insert into persons (id, project_id, properties, root_distinct_id, root_generation)
      select md5('p' || i)::uuid, 1, '{}', 'u' || i, 0 from generate_series(1, ${count}) i`);
    yield* query(`
      insert into person_distinct_ids (project_id, distinct_id, person_id)
      select 1, d, md5('p' || i)::uuid from generate_series(1, ${count}) i,
        lateral (values ('u' || i), ('a' || i)) v(d)`);
  });

const returningAfterErase = (overCap: boolean) =>
  withCatalog((writer) =>
    Effect.gen(function* test() {
      yield* seedMerged(300);
      yield* write([event("$pageview", "erin")]);
      yield* publish(writer);
      const state = yield* identityState(1);
      expect(joinable(state)).toBe(true);
      expect(state?.published).toBe(state?.head);
      const keys = Effect.map(
        read(
          "SELECT person_key, count(*) AS n FROM events WHERE distinct_id = 'erin' GROUP BY person_key ORDER BY person_key",
        ),
        (data) =>
          data.rows.map((row) => [String(row["person_key"]), Number(row["n"])]),
      );
      expect(yield* keys).toEqual([["d:erin", 1]]);
      if (overCap) {
        yield* query(`
          insert into person_distinct_ids (project_id, distinct_id, person_id)
          select 1, 'x' || i, md5('p1')::uuid from generate_series(1, ${DELTA_KEY_LIMIT + 1}) i`);
      }
      const erased = yield* ownerId("erin");
      yield* clocksMovedOn;
      expect(
        (yield* call(`/1/persons/${erased}/`, { method: "DELETE" })).status,
      ).toBe(202);
      yield* clocksMovedOn;
      yield* write([fresh(event("$pageview", "erin"))]);
      const returned = yield* ownerId("erin");
      expect(returned).toBeDefined();
      expect(returned).not.toBe(erased);
      expect(
        (yield* query<{ generation: number }>(
          "select profile_generation as generation from basin_erasure where project_id = 1 and distinct_id = 'erin'",
        ))[0]?.generation,
      ).toBe(1);
      expect(yield* keys).toEqual(
        [
          ["d:erin", 1],
          [String(returned), 1],
        ].toSorted((left, right) =>
          String(left[0]).localeCompare(String(right[0])),
        ),
      );
      const lag = yield* read(
        "SELECT count(DISTINCT person_key) AS n FROM events",
      );
      if (overCap) {
        expect(lag).toMatchObject({ identity: { stale: true } });
      } else {
        expect(lag).not.toHaveProperty("identity");
      }
      yield* publish(writer);
      expect(yield* keys).toEqual(
        [
          ["d:erin", 1],
          [String(returned), 1],
        ].toSorted((left, right) =>
          String(left[0]).localeCompare(String(right[0])),
        ),
      );
    }),
  );

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "returning id after a profile erasure",
  (it) => {
    it.effect(
      "takes the new person's key with the delta inline",
      () => returningAfterErase(false),
      180_000,
    );
    it.effect(
      "takes the new person's key with the override delta over its cap",
      () => returningAfterErase(true),
      180_000,
    );
  },
);
