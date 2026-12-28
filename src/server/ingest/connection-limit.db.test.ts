import { expect } from "@effect/vitest";
import { ConfigProvider, Effect, Redacted, Schema } from "effect";

import { postgresDatabase, requestPgLayer } from "../../db/database.ts";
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
  portableSql,
  TestDatabase,
} from "../testing/databases.ts";
import { foldRows } from "../testing/fold-records.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import { addKey } from "../testing/keys.ts";
import { logged } from "../testing/logs.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";
import { addProject } from "../testing/projects.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";
import { testDatabaseUrl } from "../testing/test-database.ts";
import { tokenDigest } from "./project-tokens.ts";
import { makeTokenCache, TOKEN_CACHE_LIMITS } from "./token-authority.ts";

const KNOWN = "phc_known";
const UNSEEN = "phc_unseen";
const UNKNOWN = "phc_nobody";
const KEY = "phx_shortage";
const ROLE = "openhawk_test_refused";
const REFUSED_STATEMENTS = 200;

const refusedByPostgres = Effect.gen(function* () {
  yield* Effect.acquireRelease(
    Effect.andThen(
      portableSql(`drop role if exists ${ROLE}`),
      portableSql(
        `create role ${ROLE} login connection limit 0 password '${ROLE}'`,
      ),
    ),
    () => portableSql(`drop role ${ROLE}`),
  );
  const url = new URL(
    Redacted.value(
      yield* testDatabaseUrl.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
        Effect.orDie,
      ),
    ),
  );
  url.username = ROLE;
  url.password = ROLE;
  return postgresDatabase(requestPgLayer(url.href));
});

const refusedByD1 = Effect.map(
  failingD1(
    Array.from(
      { length: REFUSED_STATEMENTS },
      () => "D1_ERROR: D1 DB is overloaded. Too many requests queued.",
    ),
  ),
  ({ database }) => database,
);

const Listing = Schema.Struct({
  results: Schema.Array(Schema.Struct({ event: Schema.String })),
});

const LogLine = Schema.fromJsonString(
  Schema.Struct({ level: Schema.String, message: Schema.Unknown }),
);

const setup = Effect.gen(function* () {
  yield* addProject(KNOWN, { settings: { session_recording_opt_in: true } });
  yield* addProject(UNSEEN);
  yield* addKey(KEY);
  resetSentRows();
  const { dialect, layer } = yield* TestDatabase;
  const refusing = yield* dialect === "postgres"
    ? refusedByPostgres
    : refusedByD1;
  const tokens = yield* makeTokenCache({
    ...TOKEN_CACHE_LIMITS,
    foundMs: 0,
    unknownMs: 0,
  });
  const replays = bucketReplayStore(memoryBucket());
  const sent: StreamRecord[] = [];
  const append = (records: readonly StreamRecord[]) =>
    Effect.sync(() => {
      sent.push(...structuredClone(records));
    });
  const on = (database: DatabaseLayer) => {
    const post = (path: string, body: object) =>
      Effect.map(
        app.call(
          path,
          { method: "POST", body: JSON.stringify(body) },
          {
            database,
            tokens,
            sink: pipelineEventSink({ database, tokens }, { append }, replays),
          },
        ),
        ({ status }) => status,
      );
    const visitor = { distinct_id: "visitor" };
    return {
      capture: (token: string, event: string) =>
        post("/e/", { event, properties: { token, ...visitor } }),
      batch: (token: string, events: readonly string[]) =>
        post("/batch/", {
          api_key: token,
          batch: events.map((event) => ({ event, ...visitor })),
        }),
      record: (token: string) =>
        post("/s/", {
          event: "$snapshot",
          properties: {
            token,
            ...visitor,
            $session_id: "s-shortage",
            $snapshot_data: [
              { type: 3, timestamp: Date.now(), data: { source: 1 } },
            ],
          },
        }),
      flags: (token: string) => post("/flags/?v=2", { token, ...visitor }),
    };
  };
  const listed = Effect.gen(function* () {
    sentRows.push(...sent);
    yield* foldRows(null, 1, sent);
    const { body } = yield* withIssueArchive(
      app.call(
        "/api/projects/1/events/",
        { headers: { authorization: `Bearer ${KEY}` } },
        { database: layer, replays },
      ),
      hawkqlSyntax,
    );
    return Schema.decodeUnknownSync(Listing)(body)
      .results.map(({ event }) => event)
      .toSorted();
  });
  return { tokens, sent, listed, open: on(layer), full: on(refusing) };
});

const digestOf = (token: string) =>
  tokenDigest(token).pipe(Effect.provide(WebCryptoLayer));

const roll = Effect.gen(function* () {
  const digest = yield* digestOf("phc_rolled");
  yield* dialectSql({
    postgres: "update projects set token = 'phc_rolled' where id = 1",
    d1: `update projects set token = 'phc_rolled', token_digest = '${digest}' where id = 1`,
  });
});

onEachDatabase("a database that refuses more connections", (it) => {
  it.effect("keeps the events of a remembered token until they're stored", () =>
    Effect.gen(function* () {
      const { sent, listed, open, full } = yield* setup;
      expect(yield* open.capture(KNOWN, "before")).toBe(200);
      expect(yield* full.capture(KNOWN, "during")).toBe(200);
      expect(yield* full.batch(KNOWN, ["first", "second"])).toBe(200);
      expect(yield* full.flags(KNOWN)).toBe(200);
      expect(yield* open.capture(KNOWN, "after")).toBe(200);
      expect(sent.map(({ project_id }) => project_id)).toEqual([1, 1, 1, 1, 1]);
      expect(yield* listed).toEqual([
        "after",
        "before",
        "during",
        "first",
        "second",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("logs once why remembered projects are used", () =>
    logged((lines) =>
      Effect.gen(function* () {
        const { dialect } = yield* TestDatabase;
        const { open, full } = yield* setup;
        expect(yield* open.capture(KNOWN, "before")).toBe(200);
        const { length } = lines;
        expect(yield* full.capture(KNOWN, "first")).toBe(200);
        expect(yield* full.batch(KNOWN, ["second"])).toBe(200);
        expect(yield* full.flags(KNOWN)).toBe(200);
        expect(
          lines
            .slice(length)
            .map((line) => Schema.decodeUnknownSync(LogLine)(line)),
        ).toEqual([
          {
            level: "WARN",
            message: [
              "the database refuses project lookups, using remembered projects",
              { reason: dialect === "postgres" ? "53300" : "overloaded" },
            ],
          },
        ]);
      }),
    ).pipe(Effect.scoped),
  );

  it.effect("answers 503 to what it can't place, and nothing lasts", () =>
    Effect.gen(function* () {
      const { sent, open, full } = yield* setup;
      expect(yield* open.capture(KNOWN, "before")).toBe(200);
      for (const token of [UNSEEN, UNKNOWN]) {
        expect(yield* full.capture(token, "refused")).toBe(503);
        expect(yield* full.batch(token, ["refused"])).toBe(503);
        expect(yield* full.flags(token)).toBe(503);
      }
      expect(yield* full.record(KNOWN)).toBe(503);
      expect(sent.map(({ event }) => event)).toEqual(["before"]);

      expect(yield* open.flags(UNKNOWN)).toBe(401);
      expect(yield* open.flags(UNSEEN)).toBe(200);
      expect(yield* open.capture(UNSEEN, "resent")).toBe(200);
      expect(yield* open.record(KNOWN)).toBe(200);
      expect(sent.map(({ event, project_id }) => [event, project_id])).toEqual([
        ["before", 1],
        ["resent", 2],
        ["$recording_info", 1],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("takes a revoked token only until one lookup says so", () =>
    Effect.gen(function* () {
      const { sent, open, full } = yield* setup;
      expect(yield* open.capture(KNOWN, "before")).toBe(200);
      yield* roll;
      expect(yield* full.capture(KNOWN, "not told yet")).toBe(200);
      expect(yield* open.flags(KNOWN)).toBe(401);
      expect(yield* full.capture(KNOWN, "told")).toBe(503);
      expect(yield* full.flags(KNOWN)).toBe(503);
      expect(sent.map(({ event }) => event)).toEqual([
        "before",
        "not told yet",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a token that this instance revoked itself", () =>
    Effect.gen(function* () {
      const { tokens, sent, open, full } = yield* setup;
      expect(yield* open.capture(KNOWN, "before")).toBe(200);
      yield* tokens.forget(yield* digestOf(KNOWN));
      expect(yield* full.capture(KNOWN, "revoked")).toBe(503);
      expect(sent.map(({ event }) => event)).toEqual(["before"]);
    }).pipe(Effect.scoped),
  );
});
