import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Digest } from "effect/crypto";

import type { IngestEvent } from "../ingest/envelope.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { clocksMovedOn } from "../testing/identity-build-db.ts";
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
import { personUuid } from "./person-identity.ts";

const call = (...args: Parameters<typeof request>) =>
  withIssueArchive(request(...args));
const write = (batch: readonly IngestEvent[]) =>
  send(batch, { replay: true }).pipe(Effect.provide(sinkLayer));
const uuidOf = (project: number, root: string, generation: number) =>
  personUuid(project, root, generation).pipe(
    Effect.provide(Digest.layerWebCrypto),
  );

const fresh = (item: IngestEvent): IngestEvent => ({
  ...item,
  timestamp: new Date(Date.now() - 1000).toISOString(),
  receivedAt: new Date(Date.now() + 1).toISOString(),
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

const ownerId = (distinctId: string) =>
  Effect.map(
    query<{ id: string }>(
      `select person_id::text as id from person_distinct_ids where project_id = 1 and distinct_id = '${distinctId}'`,
    ),
    (rows) => rows[0]?.id,
  );

const erase = (personId: string) =>
  Effect.gen(function* erasePerson() {
    yield* clocksMovedOn;
    const { status } = yield* call(`/1/persons/${personId}/`, {
      method: "DELETE",
    });
    expect(status).toBe(202);
    yield* clocksMovedOn;
  });

const basinRows = (text: string) =>
  Effect.gen(function* readBasin() {
    const sql = yield* PgClient.PgClient;
    return yield* withIssueArchive(
      readEvents(1, text).pipe(
        Effect.provideService(PgClient.PgClient, sql),
        Effect.orDie,
      ),
    );
  });

const Person = Schema.NullOr(
  Schema.Struct({
    properties: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
const EventPage = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String, person: Person })),
});
const RecordingPerson = Schema.Struct({
  person: Schema.Struct({
    uuid: Schema.String,
    properties: Schema.Record(Schema.String, Schema.Unknown),
  }),
});

const eraseAndRecreate = Effect.gen(function* recreate() {
  const before = event("$pageview", "erin", { $set: { email: "old@a.test" } });
  yield* write([before, event("$snapshot", "erin", snapshot("s-old"))]);
  const old = yield* uuidOf(1, "erin", 0);
  expect(yield* ownerId("erin")).toBe(old);
  yield* erase(old);
  const after = fresh(
    event("$pageview", "erin", { $set: { email: "new@a.test" } }),
  );
  yield* write([after, fresh(event("$snapshot", "erin", snapshot("s-new")))]);
  const recreated = yield* ownerId("erin");
  expect(recreated).toBeDefined();
  expect(recreated).not.toBe(old);
  return { before, after, old, recreated };
});

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "person generations",
  (it) => {
    it.effect(
      "never shows a recreated profile on events from before a profile-only erasure (include_person)",
      () =>
        Effect.gen(function* test() {
          const { before, after } = yield* eraseAndRecreate;
          const { status, body } = yield* call(
            "/1/events/?after=2020-01-01T00:00:00Z&include_person=true",
          );
          expect(status).toBe(200);
          const persons = new Map(
            (yield* Schema.decodeUnknownEffect(EventPage)(body)).results.map(
              (row) => [row.id, row.person] as const,
            ),
          );
          expect(persons.get(after.uuid)?.properties["email"]).toBe(
            "new@a.test",
          );
          expect(persons.get(before.uuid)).toBeNull();
        }),
    );

    it.effect(
      "never shows a recreated profile on recordings from before a profile-only erasure (replay metadata)",
      () =>
        Effect.gen(function* test() {
          const { old, recreated } = yield* eraseAndRecreate;
          const shown = (session: string) =>
            Effect.gen(function* recording() {
              const response = yield* call(`/1/session_recordings/${session}/`);
              expect(response.status).toBe(200);
              return (yield* Schema.decodeUnknownEffect(RecordingPerson)(
                response.body,
              )).person;
            });
          const oldRecording = yield* shown("s-old");
          expect(oldRecording.uuid).not.toBe(recreated);
          expect(oldRecording.properties).toEqual({});
          expect(oldRecording.uuid).toBe(old);
          const newRecording = yield* shown("s-new");
          expect(newRecording.uuid).toBe(recreated);
          expect(newRecording.properties["email"]).toBe("new@a.test");

          const list = yield* call(
            "/1/session_recordings/?date_from=2020-01-01",
          );
          expect(list.status).toBe(200);
          const listed = new Map(
            (yield* Schema.decodeUnknownEffect(
              Schema.Struct({
                results: Schema.Array(
                  Schema.Struct({
                    id: Schema.String,
                    person: Schema.Struct({ uuid: Schema.String }),
                  }),
                ),
              }),
            )(list.body)).results.map(
              (row) => [row.id, row.person.uuid] as const,
            ),
          );
          expect(listed.get("s-old")).toBe(old);
          expect(listed.get("s-new")).toBe(recreated);
        }),
    );

    it.effect("keeps every generation apart across repeated erasures", () =>
      Effect.gen(function* test() {
        const first = event("$pageview", "erin");
        const events: IngestEvent[] = [first];
        yield* write([first]);
        const ids: string[] = [];
        for (let round = 0; round < 3; round += 1) {
          const id = yield* ownerId("erin");
          expect(id).toBeDefined();
          ids.push(id ?? "");
          yield* erase(id ?? "");
          const next = fresh(event("$pageview", "erin"));
          events.push(next);
          yield* write([next]);
        }
        const live = yield* ownerId("erin");
        ids.push(live ?? "");
        expect(new Set(ids).size).toBe(4);
        expect(ids).toEqual([
          yield* uuidOf(1, "erin", 0),
          yield* uuidOf(1, "erin", 1),
          yield* uuidOf(1, "erin", 2),
          yield* uuidOf(1, "erin", 3),
        ]);
        const { rows } = yield* basinRows(
          "SELECT uuid, person_key FROM events WHERE distinct_id = 'erin'",
        );
        const keyOf = new Map(
          rows.map((row) => [String(row["uuid"]), String(row["person_key"])]),
        );
        const keys = events.map((item) => keyOf.get(item.uuid));
        expect(new Set(keys).size).toBe(4);
        expect(keys.at(-1)).toBe(live);
        expect(keys.slice(0, 3)).not.toContain(live);
        const counted = yield* basinRows(
          "SELECT count(DISTINCT person_key) AS n FROM events",
        );
        expect(Number(counted.rows[0]?.["n"])).toBe(4);
      }),
    );
  },
);
