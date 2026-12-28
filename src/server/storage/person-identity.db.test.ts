import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";
import { Digest } from "effect/crypto";

import { LAKE_ANSWERS } from "../api/lake-answers.ts";
import { recordingPerson } from "../api/recording-metadata.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { hashedKey } from "../testing/keys.ts";
import {
  call as request,
  event,
  query,
  sinkLayer,
  snapshot,
  write as send,
} from "../testing/persons-fixture.ts";
import { resetSentRows } from "../testing/projected-stream.ts";
import { readEvents } from "./basin-reader.ts";
import { personKeyEntries, personUuid } from "./person-identity.ts";

const call = (...args: Parameters<typeof request>) =>
  withIssueArchive(request(...args));
const write = (batch: readonly IngestEvent[]) =>
  send(batch).pipe(Effect.provide(sinkLayer));
const uuidOf = (project: number, root: string, generation: number) =>
  personUuid(project, root, generation).pipe(
    Effect.provide(Digest.layerWebCrypto),
  );

const later = (item: IngestEvent): IngestEvent => ({
  ...item,
  timestamp: new Date(Date.now() - 60_000).toISOString(),
  receivedAt: new Date(Date.now() + 60_000).toISOString(),
});
const otherTenant = (item: IngestEvent): IngestEvent => ({
  ...item,
  token: "phc_other",
});

const reset = Effect.gen(function* resetIdentity() {
  resetSentRows();
  yield* query(
    "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, session_recordings, error_issues, api_keys, projects restart identity cascade",
  );
  yield* query(
    "insert into projects (token, name, settings) values ('phc_test', 'test', jsonb_build_object('session_recording_opt_in', true)), ('phc_other', 'other', jsonb_build_object('session_recording_opt_in', true))",
  );
  yield* query(
    `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey("phx_test_key")}')`,
  );
});
beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

interface Owner {
  readonly id: string;
  readonly root: string | null;
  readonly generation: number | null;
}
const ownerOf = (project: number, distinctId: string) =>
  Effect.map(
    query<Owner>(
      `select p.id::text as id, p.root_distinct_id as root, p.root_generation as generation
       from person_distinct_ids d join persons p on p.id = d.person_id
       where d.project_id = ${project} and d.distinct_id = '${distinctId}'`,
    ),
    (rows) => rows[0],
  );

const basinRows = (text: string) =>
  Effect.gen(function* readBasin() {
    const sql = yield* PgClient.PgClient;
    const { rows } = yield* withIssueArchive(
      readEvents(1, text).pipe(
        Effect.provideService(PgClient.PgClient, sql),
        Effect.orDie,
      ),
    );
    return rows;
  });
const people = (where = "") =>
  Effect.map(
    basinRows(
      `SELECT count(DISTINCT person_key) AS n FROM events${where ? ` WHERE ${where}` : ""}`,
    ),
    (rows) => Number(rows[0]?.["n"]),
  );

const PersonPage = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({ id: Schema.String, uuid: Schema.String }),
  ),
});
const listedIds = Effect.gen(function* listIds() {
  const { status, body } = yield* call("/1/persons/");
  expect(status).toBe(200);
  const page = yield* Schema.decodeUnknownEffect(PersonPage)(body);
  for (const person of page.results) {
    expect(person.id).toBe(person.uuid);
  }
  return page.results.map((person) => person.uuid).toSorted();
});
const EventPage = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.String)),
});
const eventsOf = (personId: string) =>
  Effect.gen(function* listEvents() {
    const { status, body } = yield* call("/1/query/", {
      method: "POST",
      body: {
        query: {
          kind: "EventsQuery",
          select: ["uuid"],
          personId,
          after: "2020-01-01T00:00:00Z",
        },
      },
    });
    expect(status).toBe(200);
    return (yield* Schema.decodeUnknownEffect(EventPage)(body)).results
      .flat()
      .toSorted();
  });

const erase = (personId: string) =>
  Effect.gen(function* erasePerson() {
    const { status } = yield* call(`/1/persons/${personId}/`, {
      method: "DELETE",
    });
    expect(status).toBe(202);
    expect((yield* call(`/1/persons/${personId}/`)).status).toBe(404);
  });

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "person identity",
  (it) => {
    it.effect(
      "flattens anonymous -> identify -> alias -> merge chains onto the first root",
      () =>
        Effect.gen(function* test() {
          yield* write([event("$pageview", "a1")]);
          yield* write([
            event("$identify", "user", { $anon_distinct_id: "a1" }),
          ]);
          yield* write([event("$pageview", "a2")]);
          yield* write([
            event("$identify", "user", { $anon_distinct_id: "a2" }),
          ]);
          yield* write([event("$create_alias", "user", { alias: "c1" })]);
          yield* write([event("$pageview", "b1")]);
          yield* write([event("$merge_dangerously", "user", { alias: "b1" })]);
          const root = yield* uuidOf(1, "a1", 0);
          for (const id of ["a1", "user", "a2", "c1", "b1"]) {
            expect(yield* ownerOf(1, id)).toEqual({
              id: root,
              root: "a1",
              generation: 0,
            });
          }
          expect(
            yield* query(
              "select id::text as id from persons where project_id = 1",
            ),
          ).toEqual([{ id: root }]);
          const entries = yield* personKeyEntries(1);
          expect(entries).toEqual(
            ["a2", "b1", "c1", "user"].map((distinctId) => ({
              distinctId,
              key: "d:a1",
              retired: [],
            })),
          );
          expect(yield* people()).toBe(1);
          const ids = yield* basinRows(
            "SELECT count(DISTINCT distinct_id) AS n FROM events",
          );
          expect(Number(ids[0]?.["n"])).toBe(4);
        }),
    );

    it.effect("keeps the same distinct id apart in two tenants", () =>
      Effect.gen(function* test() {
        yield* write([
          event("$pageview", "same"),
          otherTenant(event("$pageview", "same")),
        ]);
        const first = yield* ownerOf(1, "same");
        const second = yield* ownerOf(2, "same");
        expect(first?.id).toBe(yield* uuidOf(1, "same", 0));
        expect(second?.id).toBe(yield* uuidOf(2, "same", 0));
        expect(first?.id).not.toBe(second?.id);
        expect(yield* personKeyEntries(1)).toEqual([]);
      }),
    );

    it.effect(
      "gives an erased then recreated id a new uuid and no link to its old events",
      () =>
        Effect.gen(function* test() {
          const before = event("$pageview", "erin");
          yield* write([before]);
          const old = yield* uuidOf(1, "erin", 0);
          expect((yield* ownerOf(1, "erin"))?.id).toBe(old);
          yield* erase(old);
          expect(
            yield* query(
              "select profile_generation from basin_erasure where project_id = 1 and distinct_id = 'erin'",
            ),
          ).toEqual([{ profile_generation: 1 }]);
          const after = later(event("$pageview", "erin"));
          yield* write([after]);
          const recreated = yield* uuidOf(1, "erin", 1);
          expect(yield* ownerOf(1, "erin")).toEqual({
            id: recreated,
            root: "erin",
            generation: 1,
          });
          expect(recreated).not.toBe(old);
          expect(yield* listedIds).toEqual([recreated]);
          expect((yield* call(`/1/persons/${old}/`)).status).toBe(404);
          expect(yield* people("distinct_id = 'erin'")).toBe(2);
          const keys = yield* basinRows(
            "SELECT uuid, person_key FROM events ORDER BY uuid",
          );
          expect(keys).toEqual([
            { uuid: before.uuid, person_key: "d:erin" },
            { uuid: after.uuid, person_key: recreated },
          ]);
          expect(yield* eventsOf(recreated)).toEqual([after.uuid]);
        }),
    );

    it.effect(
      "never reuses an id when an alias of a deleted person comes back",
      () =>
        Effect.gen(function* test() {
          yield* write([event("$pageview", "anon")]);
          yield* write([
            event("$identify", "ursula", { $anon_distinct_id: "anon" }),
          ]);
          const first = yield* uuidOf(1, "anon", 0);
          expect((yield* ownerOf(1, "ursula"))?.id).toBe(first);
          yield* erase(first);
          yield* write([later(event("$pageview", "ursula"))]);
          const ursula = yield* uuidOf(1, "ursula", 1);
          expect((yield* ownerOf(1, "ursula"))?.id).toBe(ursula);
          yield* write([later(event("$pageview", "anon"))]);
          const anon = yield* uuidOf(1, "anon", 1);
          expect((yield* ownerOf(1, "anon"))?.id).toBe(anon);
          yield* write([
            later(event("$identify", "ursula", { $anon_distinct_id: "anon" })),
          ]);
          expect((yield* ownerOf(1, "anon"))?.id).toBe(ursula);
          const seen = [first, ursula, anon, yield* uuidOf(1, "ursula", 0)];
          expect(new Set(seen).size).toBe(seen.length);
          expect(yield* listedIds).toEqual([ursula]);
          expect(yield* people()).toBe(2);
          const keys = yield* basinRows(
            "SELECT DISTINCT person_key FROM events ORDER BY person_key",
          );
          expect(keys.map((row) => row["person_key"])).toEqual(
            ["d:anon", ursula].toSorted(),
          );
          expect(
            (yield* personKeyEntries(1))?.map(({ distinctId, key }) => ({
              distinctId,
              key,
            })),
          ).toEqual([
            { distinctId: "anon", key: ursula },
            { distinctId: "ursula", key: ursula },
          ]);
        }),
    );

    it.effect(
      "serves persons API ids that are stable across refetch and equal the function",
      () =>
        Effect.gen(function* test() {
          yield* write([event("$pageview", "p1"), event("$pageview", "p2")]);
          yield* write([event("$identify", "p3", { $anon_distinct_id: "p1" })]);
          const first = yield* listedIds;
          const second = yield* listedIds;
          expect(second).toEqual(first);
          const expected = [
            yield* uuidOf(1, "p1", 0),
            yield* uuidOf(1, "p2", 0),
          ];
          expect(first).toEqual(expected.toSorted());
          for (const id of first) {
            const { status, body } = yield* call(`/1/persons/${id}/`);
            expect(status).toBe(200);
            expect(body).toMatchObject({ uuid: id });
          }
          const rows = yield* query<Owner>(
            "select id::text as id, root_distinct_id as root, root_generation as generation from persons",
          );
          for (const row of rows) {
            expect(row.id).toBe(
              yield* uuidOf(1, row.root ?? "", row.generation ?? -1),
            );
          }
        }),
    );

    it.effect(
      "fails closed with 503 when person overrides outgrow the inline limits",
      () =>
        Effect.gen(function* test() {
          yield* write([event("$pageview", "root")]);
          const root = yield* uuidOf(1, "root", 0);
          yield* query(
            `insert into person_distinct_ids (project_id, distinct_id, person_id)
           select 1, 'alias-' || n, '${root}' from generate_series(1, 2001) n`,
          );
          expect(yield* personKeyEntries(1)).toBeNull();
          const sql = yield* PgClient.PgClient;
          const failure = yield* withIssueArchive(
            readEvents(
              1,
              "SELECT count(DISTINCT person_key) AS n FROM events",
            ).pipe(
              Effect.catchTags(LAKE_ANSWERS),
              Effect.provideService(PgClient.PgClient, sql),
              Effect.flip,
              Effect.orDie,
            ),
          );
          expect(failure).toMatchObject({
            status: 503,
            code: "clickhouse_at_capacity",
          });
          expect(
            Number(
              (yield* basinRows("SELECT count(*) AS n FROM events"))[0]?.["n"],
            ),
          ).toBe(1);
          yield* query(
            "delete from person_distinct_ids where distinct_id like 'alias-%' and distinct_id <> 'alias-1'",
          );
          expect(yield* personKeyEntries(1)).toEqual([
            { distinctId: "alias-1", key: "d:root", retired: [] },
          ]);
          yield* query(
            `insert into person_distinct_ids (project_id, distinct_id, person_id)
           select 1, 'long-' || n || '-' || repeat('x', 1000), '${root}' from generate_series(1, 1500) n`,
          );
          expect((yield* personKeyEntries(1))?.length).toBe(1501);
          const oversized = yield* withIssueArchive(
            readEvents(
              1,
              "SELECT count(DISTINCT person_key) AS n FROM events",
            ).pipe(
              Effect.catchTags(LAKE_ANSWERS),
              Effect.provideService(PgClient.PgClient, sql),
              Effect.flip,
              Effect.orDie,
            ),
          );
          expect(oversized).toMatchObject({
            status: 503,
            code: "clickhouse_at_capacity",
          });
        }),
    );

    it.effect("shows an erased id's old recording its old generation", () =>
      Effect.gen(function* test() {
        yield* send(
          [
            event("$pageview", "ghost"),
            event("$snapshot", "ghost", snapshot("s-ghost")),
          ],
          { replay: true },
        ).pipe(Effect.provide(sinkLayer));
        const ghost = yield* uuidOf(1, "ghost", 0);
        yield* erase(ghost);
        const entries = yield* personKeyEntries(1);
        expect(entries).toMatchObject([
          {
            distinctId: "ghost",
            key: yield* uuidOf(1, "ghost", 1),
            retired: [{ key: "d:ghost" }],
          },
        ]);
        const shown = yield* recordingPerson(1, "ghost", "s-ghost").pipe(
          Effect.map(Option.getOrThrow),
          Effect.provide(Layer.merge(adminLayer, Digest.layerWebCrypto)),
        );
        expect(shown.uuid).toBe(ghost);
        expect(shown.uuid).not.toBe(yield* uuidOf(1, "ghost", 1));
        expect(shown.properties).toEqual({});
      }),
    );
  },
);
