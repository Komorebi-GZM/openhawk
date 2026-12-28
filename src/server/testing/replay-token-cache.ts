import { Clock, Duration, Effect } from "effect";
import { TestClock } from "effect/testing";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import {
  makeTokenCache,
  TOKEN_CACHE_LIMITS,
} from "../ingest/token-authority.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { pipelineEventSink } from "../storage/pipeline-sink.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { serve } from "./app.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { scriptedPg } from "./scripted-pg.ts";
import type { Answer } from "./scripted-pg.ts";

export const token = "phc_replaycache";
export const other = "phc_replayother";

export type Kind = "analytics" | "recording" | "erasures" | "projects";
type Stall = { ms: number; uninterruptible: boolean };

export const classify = (text: string): Kind => {
  if (!text.includes("from projects")) {
    return "erasures";
  }
  if (text.includes("token_digest in")) {
    return "projects";
  }
  return text.includes("replay_erasures") ? "recording" : "analytics";
};

const listed = (sql: string, values: readonly unknown[]): string[] => {
  const list = /session_id in \((?<slots>(?:\$\d+, ?)*\$\d+)\)/u.exec(sql)
    ?.groups?.["slots"];
  if (list === undefined) {
    return [];
  }
  return list.split(",").flatMap((slot) => {
    const value = values[Number(slot.trim().slice(1)) - 1];
    return typeof value === "string" ? [value] : [];
  });
};

const encoded = (values: readonly unknown[]): string[] =>
  values.flatMap((value) => {
    if (typeof value !== "string" || !/^[[{]/u.test(value)) {
      return [];
    }
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.map(String);
    }
    if (typeof parsed !== "object" || parsed === null) {
      return [];
    }
    return Object.values(parsed).flatMap((ids: unknown) =>
      Array.isArray(ids) ? ids.map(String) : [],
    );
  });

export const sessionsIn = (
  sql: string,
  values: readonly unknown[],
): string[] => [...encoded(values), ...listed(sql, values)];

let active: StreamRecord[][] = [];
export const setup = () => {
  const bucket = memoryBucket();
  const pages: StreamRecord[][] = [];
  active = pages;
  const queries: Kind[] = [];
  const db: {
    stall: Stall;
    exists: boolean;
    optIn: unknown;
    erased: Set<string>;
    rogue: string | undefined;
  } = {
    stall: { ms: 0, uninterruptible: false },
    exists: true,
    optIn: true,
    erased: new Set<string>(),
    rogue: undefined,
  };
  const query: Answer = (sql, params) => {
    const kind = classify(sql);
    queries.push(kind);
    const asked = sessionsIn(sql, params);
    const { ms, uninterruptible } = db.stall;
    const sleep = Effect.sleep(ms);
    const stalled = uninterruptible ? Effect.uninterruptible(sleep) : sleep;
    const wait = ms === 0 ? Effect.void : stalled;
    return wait.pipe(
      Effect.andThen(Effect.all([tokenDigest(token), tokenDigest(other)])),
      Effect.map(([digest, otherDigest]) => {
        const erased = [
          ...asked.filter((id) => db.erased.has(id)),
          ...(db.rogue === undefined ? [] : [db.rogue]),
        ];
        if (kind === "erasures") {
          return erased.map((sessionId) => ({ sessionId }));
        }
        if (!db.exists) {
          return [];
        }
        const row = (id: string, key: string) => ({
          id,
          digest: key,
          anonymizeIps: false,
          settings: { session_recording_opt_in: db.optIn },
          recordingSet: true,
          recordingOptIn: db.optIn,
          erased,
        });
        return kind === "projects"
          ? [row("11", digest), row("12", otherDigest)]
          : [row("11", digest)];
      }),
      Effect.provide(WebCryptoLayer),
    );
  };
  const authority = Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS));
  const pg = scriptedPg(query);
  const sink = pipelineEventSink(
    { database: pg, tokens: authority },
    pipelineEventStream({
      send(rows) {
        pages.push(rows);
        return Promise.resolve();
      },
    }),
    bucketReplayStore(bucket),
  );
  return { sink, bucket, pages, queries, db, authority };
};

let seq = 0;
export const snapshot = (session: string, key = token) => {
  seq++;
  return {
    uuid: `0193f6d2-7c1e-7000-8000-${String(seq).padStart(12, "0")}`,
    event: "$snapshot",
    properties: {
      token: key,
      distinct_id: "customer-1",
      $session_id: session,
      $snapshot_data: [{ timestamp: Date.now(), type: 3, data: { source: 1 } }],
    },
  };
};
export const plain = () => {
  seq++;
  return JSON.stringify({
    uuid: `0193f6d2-7c1e-7000-8000-${String(seq).padStart(12, "0")}`,
    event: "signup",
    properties: { token, distinct_id: "customer-1" },
  });
};

export const post = (
  path: string,
  payload: string | object,
  sink: ReturnType<typeof setup>["sink"],
) =>
  Effect.gen(function* posted() {
    const body =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    const request = new Request(`https://openhawk.test${path}`, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "content-length": String(new TextEncoder().encode(body).byteLength),
      },
    });
    const pagesBefore = active.length;
    const started = yield* Clock.currentTimeMillis;
    const response = yield* serve(request, { sink });
    const text = yield* Effect.promise(async () => response.text());
    return {
      status: response.status,
      body: text,
      retryAfter: response.headers.get("retry-after"),
      project:
        active.length > pagesBefore
          ? String(active.at(-1)?.at(-1)?.project_id)
          : null,
      ms: (yield* Clock.currentTimeMillis) - started,
    };
  });

export const recordingInfos = (pages: StreamRecord[][]) =>
  pages.flat().filter((row) => row.kind === "recording");

export const tick = (ms: number) => TestClock.adjust(Duration.millis(ms));
export const authorityRow = (digest: string) => ({
  id: "11",
  digest,
  anonymizeIps: false,
  settings: { session_recording_opt_in: true },
});

export const digestOf = tokenDigest(token).pipe(Effect.provide(WebCryptoLayer));
