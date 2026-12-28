import { expect } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { Digest } from "effect/crypto";

import { Persons } from "../../persons/persons.ts";
import { Recordings } from "../../recordings/recordings.ts";
import { bucketReplayStore, chunkKey } from "../storage/replay-store.ts";
import type { TestApp } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import {
  onEachDatabase,
  portableSql,
  TestDatabase,
} from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { personId, seedPerson } from "../testing/persons.ts";
import { addProject } from "../testing/projects.ts";
import { seedRecording } from "../testing/recordings.ts";
import { missingPerson } from "./recording-metadata.ts";

const KEY = "phx_test_key";
const HOUR_MS = 3_600_000;
const ONE = "/session_recordings/first/";
const LIST = "/session_recordings/?date_from=-3d";
const WITH_RECORDINGS = "?delete_recordings=true";
const replays = bucketReplayStore(memoryBucket());

const Listed = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
  has_next: Schema.Boolean,
  next_cursor: Schema.optionalKey(Schema.String),
});

const send = (
  path: string,
  database: TestDatabase["Service"]["layer"],
  method: "GET" | "DELETE" = "GET",
  store = replays,
) =>
  app.call(
    `/api/projects/1${path}`,
    { method, headers: { authorization: `Bearer ${KEY}` } },
    { database, replays: store },
  );

const watched = <Service extends object>(
  service: Service,
  query: keyof Service,
  after: Effect.Effect<void>,
) =>
  new Proxy(service, {
    get: (target, name) => {
      const value: unknown = Reflect.get(target, name);
      return name === query && typeof value === "function"
        ? (...args: readonly unknown[]) => {
            const answer: unknown = Reflect.apply(value, target, args);
            return Effect.isEffect(answer)
              ? Effect.tap(answer, () => after)
              : answer;
          }
        : value;
    },
  });

const during = (
  path: string,
  query: "summaries" | "byDistinctIds",
  change: string,
) =>
  Effect.gen(function* () {
    const { layer } = yield* TestDatabase;
    const outside = yield* Effect.context<TestApp>();
    let changed = false;
    const changeOnce = Effect.suspend(() => {
      if (changed) {
        return Effect.void;
      }
      changed = true;
      return send(`/persons/${personId(1)}/${change}`, layer, "DELETE").pipe(
        Effect.tap(({ status }) =>
          Effect.sync(() => {
            expect(status).toBe(202);
          }),
        ),
        Effect.provideContext(outside),
        Effect.asVoid,
        Effect.orDie,
      );
    });
    const database =
      query === "summaries"
        ? Layer.effect(
            Recordings,
            Effect.map(Recordings, (service) =>
              watched(service, query, changeOnce),
            ),
          ).pipe(Layer.provideMerge(layer))
        : Layer.effect(
            Persons,
            Effect.map(Persons, (service) =>
              watched(service, query, changeOnce),
            ),
          ).pipe(Layer.provideMerge(layer));
    const answer = yield* send(path, database);
    expect(changed).toBe(true);
    return { status: answer.status, body: answer.body };
  });

const seed = Effect.gen(function* () {
  yield* addProject("phc_a");
  yield* addKey(KEY);
  yield* seedPerson(1, { ids: ["ann"], properties: { email: "ann@a.com" } });
  yield* seedPerson(2, { ids: ["bob"] });
  const now = Date.now();
  for (const [index, session] of ["first", "second", "third"].entries()) {
    const at = new Date(now - (index + 1) * HOUR_MS).toISOString();
    yield* seedRecording(session, {
      distinctId: index === 0 ? "ann" : "bob",
      start: at,
      received: at,
      blocks: [{ url: `https://example.com/${session}` }],
    });
  }
});

onEachDatabase("A recording read while its person is deleted", (it) => {
  it.effect("finds no recording deleted after it was read", () =>
    Effect.gen(function* () {
      yield* seed;
      expect(yield* during(ONE, "summaries", WITH_RECORDINGS)).toMatchObject({
        status: 404,
        body: { detail: "Recording not found" },
      });
    }),
  );

  it.effect("shows no profile deleted after it was read", () =>
    Effect.gen(function* () {
      yield* seed;
      const { uuid } = yield* missingPerson(1, "ann").pipe(
        Effect.provide(Digest.layerWebCrypto),
      );
      expect(yield* during(ONE, "byDistinctIds", "")).toMatchObject({
        status: 200,
        body: { id: "first", person: { id: null, uuid, properties: {} } },
      });
    }),
  );

  it.effect("lists no recording deleted after it was read", () =>
    Effect.gen(function* () {
      yield* seed;
      const { body } = yield* during(LIST, "summaries", WITH_RECORDINGS);
      const { results } = yield* Schema.decodeUnknownEffect(Listed)(body);
      expect(results.map(({ id }) => id)).toEqual(["second", "third"]);
    }),
  );

  it.effect("keeps the next page when a whole page was deleted", () =>
    Effect.gen(function* () {
      yield* seed;
      const path = `${LIST}&limit=1`;
      const { body } = yield* during(path, "summaries", WITH_RECORDINGS);
      const page = yield* Schema.decodeUnknownEffect(Listed)(body);
      expect(page).toMatchObject({ results: [], has_next: true });
      expect(page).toHaveProperty("next_cursor");
      const after = encodeURIComponent(page.next_cursor ?? "");
      const { layer } = yield* TestDatabase;
      const next = yield* send(`${path}&after=${after}`, layer);
      expect(next.body).toMatchObject({ results: [{ id: "second" }] });
    }),
  );

  it.effect("sends no blocks of a recording deleted while they were read", () =>
    Effect.gen(function* () {
      yield* seed;
      const { layer } = yield* TestDatabase;
      const outside = yield* Effect.context<TestApp>();
      const chunk = {
        projectId: 1,
        sessionId: "first",
        uuid: "0193f6d2-7c1e-7000-8000-000000000099",
        startMs: 1,
        endMs: 2,
        body: '["w1",{"timestamp":1}]\n',
      };
      yield* replays.put(chunk);
      yield* portableSql(
        `update session_recording_blocks set object_key = '${chunkKey(chunk)}' where session_id = 'first'`,
      );
      const path = `${ONE}snapshots?source=blob_v2&start_blob_key=0&end_blob_key=0`;
      expect((yield* send(path, layer)).status).toBe(200);
      const { status, body } = yield* send(path, layer, "GET", {
        ...replays,
        read: (range) =>
          Effect.tap(replays.read(range), () =>
            send(ONE, layer, "DELETE").pipe(
              Effect.provideContext(outside),
              Effect.orDie,
            ),
          ),
      });
      expect({ status, body }).toMatchObject({
        status: 404,
        body: { detail: "Recording not found" },
      });
    }),
  );
});
