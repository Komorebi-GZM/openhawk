import { randomBytes } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";

import { expect, layer } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { serve, testApp } from "../testing/app.ts";
import { logged } from "../testing/logs.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { MAX_WAITING_BYTES, REQUEST_BYTES } from "./capture-delivery.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";

const MB = 1_000_000;
const PIECE_BYTES = 64 * 1024;
const TOKEN = "phc_waiting";
const DATE = "2026-01-01T00:00:00.000Z";

setFlagsFromString("--expose-gc");
const collect: unknown = runInNewContext("gc");

const heldBytes = () => {
  if (typeof collect === "function") {
    Reflect.apply(collect, undefined, []);
    Reflect.apply(collect, undefined, []);
  }
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
};

const ROWS = 5;
const ROW_BYTES = 900_000;

const rows = (bytes: number) =>
  Array.from({ length: ROWS }, () => ({
    event: "e",
    uuid: crypto.randomUUID(),
    distinct_id: "ana",
    timestamp: DATE,
    properties: { text: randomBytes(bytes / 2).toString("hex") },
  }));

const v1Headers = () => ({
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
  "content-encoding": "gzip",
  "user-agent": "posthog-node/6.8.3",
  "posthog-sdk-info": "posthog-node/6.8.3",
  "posthog-attempt": "1",
  "posthog-request-id": crypto.randomUUID(),
  "posthog-request-timestamp": DATE,
});

const legacy = (bytes = ROW_BYTES) => ({
  path: "/batch/?compression=gzip-js",
  headers: {},
  body: { api_key: TOKEN, batch: rows(bytes) },
});

const v1 = (bytes = ROW_BYTES) => ({
  path: "/i/v1/analytics/events",
  headers: v1Headers(),
  body: { created_at: DATE, batch: rows(bytes) },
});

const recording = () => ({
  path: "/s/?compression=gzip-js",
  headers: {},
  body: [
    {
      event: "$snapshot",
      properties: {
        token: TOKEN,
        distinct_id: "ana",
        $session_id: "s1",
        $snapshot_data: [
          {
            type: 3,
            timestamp: Date.parse(DATE),
            data: randomBytes(ROW_BYTES / 2).toString("hex"),
          },
        ],
      },
    },
  ],
});

type Sent = ReturnType<typeof legacy | typeof v1 | typeof recording>;

const requestOf = ({ path, headers, body }: Sent) => {
  const packed = gzipSync(JSON.stringify(body), { level: 1 });
  const pieces: Uint8Array[] = [];
  for (let at = 0; at < packed.length; at += PIECE_BYTES) {
    pieces.push(Uint8Array.from(packed.subarray(at, at + PIECE_BYTES)));
  }
  const init = {
    method: "POST",
    headers,
    body: new ReadableStream<Uint8Array>({
      pull: (controller) => {
        const piece = pieces.shift();
        if (piece === undefined) {
          controller.close();
        } else {
          controller.enqueue(piece);
        }
      },
    }),
    duplex: "half",
  };
  return new Request(`https://openhawk.test${path}`, init);
};

const settle = TestClock.withLive(Effect.sleep("5 millis"));

const setup = () => {
  const upload = Promise.withResolvers<void>();
  const send = Promise.withResolvers<void>();
  const started = { uploads: 0, sends: 0 };
  const sink = pipelineEventSink(
    {
      database: scriptedPg((sql) =>
        sql.trim().startsWith('select d.session_id as "sessionId"')
          ? Effect.succeed([])
          : tokenDigest(TOKEN).pipe(
              Effect.map((digest) => [
                {
                  id: "42",
                  erased: [],
                  digest,
                  anonymizeIps: false,
                  settings: { session_recording_opt_in: true },
                },
              ]),
              Effect.provide(WebCryptoLayer),
            ),
      ),
      tokens: freshTokens(),
    },
    {
      append: () =>
        Effect.suspend(() => {
          started.sends += 1;
          return Effect.promise(() => send.promise);
        }),
    },
    {
      ...bucketReplayStore(memoryBucket()),
      put: () =>
        Effect.suspend(() => {
          started.uploads += 1;
          return Effect.promise(() => upload.promise);
        }),
    },
  );
  const post = (sent: () => Sent) =>
    Effect.suspend(() => serve(requestOf(sent()), { sink }));
  const waiting = (sent: () => Sent, stage: keyof typeof started) =>
    Effect.gen(function* () {
      const before = started[stage];
      const posting = yield* Effect.forkChild(post(sent));
      while (started[stage] === before) {
        yield* settle;
      }
      return posting;
    });
  return { upload, send, started, post, waiting };
};

layer(testApp)("requests that wait for storage", (it) => {
  it.effect.each([
    ["events", legacy, ROWS * ROW_BYTES],
    ["events on the newer path", v1, ROWS * ROW_BYTES],
    ["a recording that is uploaded", recording, 0],
  ] as const)("hold only what is left to send: %s", ([, sent, left]) =>
    Effect.gen(function* () {
      const { upload, send, waiting } = setup();
      upload.resolve();
      const first = yield* waiting(sent, "sends");
      const start = heldBytes();
      const rest = yield* Effect.replicateEffect(waiting(sent, "sends"), 4);
      const each = (heldBytes() - start) / rest.length;
      expect(each).toBeLessThan(left + 0.4 * MB);
      send.resolve();
      const answers = yield* Fiber.joinAll([first, ...rest]);
      expect(answers.map(({ status }) => status)).toEqual([
        200, 200, 200, 200, 200,
      ]);
    }),
  );

  it.effect.each([
    ["events", legacy],
    ["events on the newer path", v1],
  ] as const)(
    "are refused at once above the limit that they share: %s",
    ([, sent]) =>
      logged((logs) =>
        Effect.gen(function* () {
          const { upload, send, started, post, waiting } = setup();
          const each = ROWS * ROW_BYTES + REQUEST_BYTES;
          const fitting = Math.floor(MAX_WAITING_BYTES / each);
          const held = yield* Effect.replicateEffect(
            waiting(sent, "sends"),
            fitting,
          );
          const uploading = yield* waiting(recording, "uploads");
          const before = { ...started };
          for (const refused of [sent, recording]) {
            const answer = yield* post(refused);
            expect(answer.status).toBe(503);
            expect(answer.headers.get("retry-after")).toBe("1");
          }
          expect(started).toEqual(before);
          expect(logs.join("\n")).toContain('"error":"send:full"');
          held.push(yield* waiting(() => legacy(100), "sends"));
          upload.resolve();
          send.resolve();
          const answers = yield* Fiber.joinAll([...held, uploading]);
          expect(new Set(answers.map(({ status }) => status))).toEqual(
            new Set([200]),
          );
          expect((yield* post(sent)).status).toBe(200);
        }),
      ),
    20_000,
  );
});
