import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { scriptedPg } from "../testing/scripted-pg.ts";
import type { Answer } from "../testing/scripted-pg.ts";
import { symbolSet } from "../testing/test-bundle.ts";
import { freshTokens } from "../testing/token-cache.ts";
import type { CaptureSymbols } from "./pipeline-sink.ts";
import { pipelineEventSink } from "./pipeline-sink.ts";
import { bucketReplayStore } from "./replay-store.ts";
import { CAPTURE_DEADLINE_MS } from "./send-bound.ts";
import type { StreamRecord } from "./stream-record.ts";
import { bucketSymbolStore, indexKey } from "./symbol-store.ts";
import { bindIndexText, makeSymbolCaches } from "./symbolicator.ts";

const token = "phc_a";
const date = "2026-01-01T00:00:00.000Z";
const item: IngestEvent = {
  token,
  uuid: "0193f6d2-7c1e-7000-8000-000000000005",
  event: "$exception",
  distinctId: "u",
  timestamp: date,
  receivedAt: date,
  properties: {},
};
const setup = (symbols: CaptureSymbols, lookupMs = 0) => {
  const bucket = memoryBucket();
  const pages: StreamRecord[][] = [];
  const statements: string[] = [];

  const query: Answer = (sql) => {
    statements.push(sql.trim());
    if (sql.includes("from error_tracking_symbol_sets")) {
      return Effect.succeed(
        ["first", "second", "other"].map((ref) => ({
          projectId: 42,
          ref,
          storageKey: `p/42/symbol-sets/${ref}`,
          contentHash: ref,
          contentLength: null,
        })),
      );
    }
    return tokenDigest(token).pipe(
      Effect.map((digest) => [
        {
          id: "42",
          erased: [],
          digest,
          anonymizeIps: true,
          settings: { session_recording_opt_in: true },
          recordingSet: true,
          recordingOptIn: true,
        },
      ]),
      Effect.delay(lookupMs),
      Effect.provide(WebCryptoLayer),
    );
  };
  const pg = scriptedPg(query);
  const sink = pipelineEventSink(
    { database: pg, tokens: freshTokens() },
    pipelineEventStream({
      send(rows) {
        pages.push(rows);
        return Promise.resolve();
      },
    }),
    bucketReplayStore(bucket),
    symbols,
  );
  return { sink, pages, statements };
};

const minified = (chunk: string, name: string): IngestEvent => ({
  ...item,
  properties: {
    $exception_list: [
      {
        type: "RangeError",
        stacktrace: {
          type: "raw",
          frames: [
            {
              platform: "web:javascript",
              chunk_id: chunk,
              filename: `${chunk}.js`,
              function: name,
              lineno: 1,
              colno: 1,
              in_app: true,
            },
          ],
        },
      },
    ],
  },
});

const mappedSink = (delay: number) =>
  Effect.gen(function* () {
    const store = bucketSymbolStore(memoryBucket());
    for (const ref of ["first", "second", "other"]) {
      yield* store.put(
        indexKey(`p/42/symbol-sets/${ref}`),
        bindIndexText(
          ref,
          JSON.stringify({
            version: 2,
            sources: ["checkout.ts"],
            names: [],
            mappings: "AAAA",
            ignoreList: [],
            scoped: true,
            dart2js: false,
            scopes: [0, 0, 0, 5, 0],
            scopeNames: [ref === "other" ? "save" : "load"],
          }),
        ),
      );
    }
    const started = yield* Deferred.make<boolean>();
    return {
      started,
      ...setup({
        caches: makeSymbolCaches(),
        store: {
          ...store,
          bytes: (key) =>
            Effect.andThen(
              Deferred.succeed(started, true),
              Effect.delay(store.bytes(key), delay),
            ),
        },
      }),
    };
  });

it.effect(
  "uses the same late lookup for grouping, including across builds",
  () =>
    Effect.gen(function* () {
      const { started, sink, pages, statements } = yield* mappedSink(20);
      const first = minified("first", "x");
      const second = minified("second", "z");
      const other = minified("other", "x");
      const write = yield* Effect.forkChild(sink.write([first, second, other]));
      yield* Deferred.await(started);
      yield* TestClock.adjust(100);
      yield* Fiber.join(write);
      yield* sink.write([first]);
      const [before, after, distinct] = pages[0] ?? [];
      expect(before?.properties).toContain("Resolved function name");
      expect(before?.fingerprint).toBeTruthy();
      expect(after?.fingerprint).toBe(before?.fingerprint);
      expect(distinct?.fingerprint).not.toBe(before?.fingerprint);
      expect(pages[1]?.[0]?.fingerprint).toBe(before?.fingerprint);
      expect(
        statements.filter((sql) => sql.includes("error_tracking_symbol_sets")),
      ).toHaveLength(1);
    }),
);

const newMap = (delay: number, lookupMs = 0) => {
  const bucket = memoryBucket();
  bucket.objects.set(
    "p/42/symbol-sets/first",
    symbolSet(
      "function x(){throw 1}",
      JSON.stringify({
        version: 3,
        sources: ["checkout.ts"],
        sourcesContent: ["function load() { throw 1 }"],
        names: ["load"],
        mappings: "AAAAA",
      }),
    ),
  );
  const store = bucketSymbolStore(bucket);
  return setup(
    {
      caches: makeSymbolCaches(),
      store: {
        ...store,
        bytes: (key) => Effect.delay(store.bytes(key), delay),
        size: (key) => Effect.delay(store.size(key), delay),
        put: (key, value) => Effect.delay(store.put(key, value), delay),
      },
    },
    lookupMs,
  );
};

const settle = TestClock.withLive(Effect.sleep(5));

const advance = (ms: number) =>
  Effect.gen(function* () {
    for (let passed = 0; passed < ms; passed += 100) {
      yield* settle;
      yield* TestClock.adjust(100);
    }
    yield* settle;
  });

it.effect("waits for the first load of a new map", () =>
  Effect.gen(function* () {
    const { sink, pages } = newMap(800);
    const write = yield* Effect.forkChild(sink.write([minified("first", "x")]));
    yield* advance(3300);
    yield* Fiber.join(write);
    expect(pages[0]?.[0]?.properties).toContain("checkout.ts");
    expect(pages[0]?.[0]?.properties).not.toContain("resolve_failure");
  }),
);

it.effect("counts a slow project lookup against the wait for a map", () =>
  Effect.gen(function* () {
    const { sink, pages } = newMap(12_000, 1400);
    const write = yield* Effect.forkChild(sink.write([minified("first", "x")]));
    yield* advance(5100);
    expect(pages[0]?.[0]?.properties).toContain("resolve_failure");
    yield* Fiber.join(write);
  }),
);

it.effect(
  "bounds a stuck lookup and remembers a recent timeout when the same stack warms",
  () =>
    Effect.gen(function* () {
      const { started, sink, pages } = yield* mappedSink(12_000);
      const first = minified("first", "x");
      const signup = {
        ...item,
        event: "signup",
        uuid: "0193f6d2-7c1e-7000-8000-000000000006",
      };
      const write = yield* Effect.forkChild(sink.write([first, signup]));
      yield* Deferred.await(started);
      yield* TestClock.adjust(CAPTURE_DEADLINE_MS - 1000);
      yield* Fiber.join(write);
      expect(pages[0]?.map((row) => row.event)).toEqual([
        "$exception",
        "signup",
      ]);
      expect(pages[0]?.[0]?.properties).toContain("resolve_failure");
      yield* TestClock.adjust(12_000);
      yield* sink.write([first]);
      expect(pages[1]?.[0]?.properties).toContain("resolved_name");
      expect(pages[1]?.[0]?.fingerprint).toBe(pages[0]?.[0]?.fingerprint);
    }),
);

const manual = (chunk: string, key: string) => {
  const event = minified(chunk, "x");
  return {
    ...event,
    properties: { ...event.properties, $exception_fingerprint: key },
  };
};
const partial = (name: string) => ({
  ...item,
  event: "$exception",
  properties: {
    $exception_list: [
      {
        type: "RangeError",
        stacktrace: {
          type: "raw",
          frames: [
            {
              platform: "web:javascript",
              filename: "first.js",
              chunk_id: "first",
              lineno: 1,
              colno: 1,
              function: "x",
              in_app: true,
            },
            {
              platform: "web:javascript",
              filename: "other.js",
              function: name,
              in_app: true,
            },
          ],
        },
      },
    ],
  },
});

it.effect(
  "retains manual grouping and keeps a partial map from dropping the unmapped frame",
  () =>
    Effect.gen(function* () {
      const { sink, pages } = yield* mappedSink(0);
      yield* sink.write([
        manual("first", "a"),
        manual("other", "a"),
        manual("first", "b"),
        partial("load"),
        partial("save"),
      ]);
      const [first, same, other, load, save] = pages[0] ?? [];
      expect(first?.properties).toContain('"manual"');
      expect(first?.fingerprint).toBe(same?.fingerprint);
      expect(first?.fingerprint).not.toBe(other?.fingerprint);
      expect(load?.properties).toContain("resolved_name");
      expect(load?.fingerprint).not.toBe(save?.fingerprint);
    }),
);

it.effect("stores a large error with a thousand library frames", () =>
  Effect.gen(function* () {
    const { sink, pages } = yield* mappedSink(0);
    const frames = Array.from({ length: 100 }, (_unused, at) => ({
      platform: "python",
      filename: `django/f${at}.py`,
      function: `fn${at}`,
      in_app: false,
      context_line: "c".repeat(650),
    }));
    const causes = Array.from({ length: 10 }, () => ({
      type: "RangeError",
      stacktrace: { type: "raw", frames },
    }));
    yield* sink.write([{ ...item, properties: { $exception_list: causes } }]);
    expect(pages[0]?.[0]?.fingerprint).toBeTruthy();
  }),
);
