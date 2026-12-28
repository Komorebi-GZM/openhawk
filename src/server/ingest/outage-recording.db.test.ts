import { expect } from "@effect/vitest";
import { Effect, Layer, Predicate } from "effect";

import type { DatabaseLayer } from "../../db/database.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import * as app from "../testing/app.ts";
import {
  dialectSql,
  failingD1,
  onEachDatabase,
  TestDatabase,
} from "../testing/databases.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { listed, signedIn } from "../testing/users.ts";
import { tokenDigest } from "./project-tokens.ts";
import { makeTokenCache, TOKEN_CACHE_LIMITS } from "./token-authority.ts";

const TOKEN = "phc_masked";
const MASKING = { maskAllInputs: true, maskTextSelector: "*" };
const OUTAGE_STATEMENTS = 200;

const save = (settings: object) =>
  Effect.gen(function* () {
    const { layer } = yield* TestDatabase;
    const { status } = yield* app.call(
      "/api/projects/1/",
      { method: "PATCH", body: JSON.stringify(settings) },
      {
        database: layer,
        user: signedIn("olive", "owner"),
        members: [listed("olive", "owner")],
      },
    );
    expect(status).toBe(200);
  });

const recordingProject = Effect.gen(function* () {
  const digest = yield* tokenDigest(TOKEN).pipe(Effect.provide(WebCryptoLayer));
  yield* dialectSql({
    postgres: `insert into projects (token, name) values ('${TOKEN}', 'masked')`,
    d1: `insert into projects (id, token, token_digest, name) values (1, '${TOKEN}', '${digest}', 'masked')`,
  });
  yield* save({ session_recording_opt_in: true, autocapture_opt_out: true });
});

const worker = Effect.gen(function* () {
  const tokens = yield* makeTokenCache({ ...TOKEN_CACHE_LIMITS, foundMs: 0 });
  const sent: StreamRecord[] = [];
  const ask = (database: DatabaseLayer, path: string, body?: object) =>
    app.call(
      path,
      body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
      {
        database,
        tokens,
        sink: pipelineEventSink(
          { database, tokens },
          {
            append: (records) =>
              Effect.sync(() => {
                sent.push(...records);
              }),
          },
          bucketReplayStore(memoryBucket()),
        ),
      },
    );
  return { sent, ask };
});

const visitor = { token: TOKEN, distinct_id: "visitor" };

const configsFrom = (
  { ask }: Effect.Success<typeof worker>,
  database: DatabaseLayer,
) =>
  Effect.gen(function* () {
    const script = yield* ask(database, `/array/${TOKEN}/config.js`);
    const answers = [
      yield* ask(database, `/array/${TOKEN}/config`),
      yield* ask(database, "/flags/?v=2&config=true", visitor),
      yield* ask(database, "/flags/", visitor),
      yield* ask(database, "/decide/?v=3", visitor),
    ];
    const scripted: unknown = JSON.parse(
      /config: (?<config>.*),\n/u.exec(script.text)?.groups?.["config"] ??
        "null",
    );
    return [scripted, ...answers.map(({ body }) => body)].map((config) =>
      Predicate.isObject(config)
        ? {
            sessionRecording: config["sessionRecording"],
            autocapture_opt_out: config["autocapture_opt_out"],
          }
        : config,
    );
  });

const unreachable = Effect.gen(function* () {
  const { dialect } = yield* TestDatabase;
  if (dialect === "postgres") {
    return app.unreachableDatabase;
  }
  const { database } = yield* failingD1(
    Array.from({ length: OUTAGE_STATEMENTS }, () => "Network connection lost"),
  );
  return database;
});

const slow = Effect.map(TestDatabase, ({ layer }) =>
  Layer.provide(layer, Layer.effectDiscard(Effect.never)),
);

onEachDatabase("recording settings while the database can't be asked", (it) => {
  it.effect.each([
    ["is unreachable", unreachable],
    ["is too slow to answer", slow],
  ] as const)(
    "after another instance saves masking, one that remembers none starts no recording while the database %s, and still accepts events",
    ([, outage]) =>
      Effect.gen(function* () {
        yield* recordingProject;
        const { layer } = yield* TestDatabase;
        const failing = yield* outage;
        const remembering = yield* worker;
        for (const config of yield* configsFrom(remembering, layer)) {
          expect(config).toMatchObject({
            sessionRecording: { endpoint: "/s/", masking: null },
          });
        }

        yield* save({ session_recording_masking_config: MASKING });
        expect(yield* configsFrom(remembering, failing)).toEqual(
          Array.from({ length: 5 }, () => ({
            sessionRecording: false,
            autocapture_opt_out: true,
          })),
        );
        const { status } = yield* remembering.ask(failing, "/e/", {
          event: "during",
          properties: visitor,
        });
        expect(status).toBe(200);
        expect(remembering.sent.map(({ event }) => event)).toEqual(["during"]);

        for (const config of yield* configsFrom(remembering, layer)) {
          expect(config).toMatchObject({
            sessionRecording: { endpoint: "/s/", masking: MASKING },
          });
        }
      }).pipe(Effect.scoped),
    60_000,
  );
});
