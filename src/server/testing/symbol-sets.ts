import { expect } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";

import { Purge } from "../../purge/purge.ts";
import { Timestamp } from "../api/row-schemas.ts";
import { bucketSymbolStore } from "../storage/symbol-store.ts";
import type { Sent } from "./app.ts";
import { call, portableSql } from "./databases.ts";
import { addKey } from "./keys.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { addProject } from "./projects.ts";

export const bucket = memoryBucket();
const symbols = bucketSymbolStore(bucket);

export const cleanUp = Effect.gen(function* () {
  const purge = yield* Purge;
  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
  yield* purge.expireSymbolSets(monthAgo, 100, symbols.remove);
});

const KEY = "phx_symbols_key";
export const OTHER_KEY = "phx_other_project_key";
export const BASE = "/api/projects/1/error_tracking";
export const UPLOAD = Uint8Array.from(
  { length: 512 },
  (_byte, index) => index % 256,
);

export const seedShop = Effect.gen(function* () {
  bucket.objects.clear();
  yield* addProject("phc_symbols");
  yield* addProject("phc_other");
  yield* addKey(KEY, { scopedTeams: [1] });
  yield* addKey(OTHER_KEY, { scopedTeams: [2] });
});

export const send = (path: string, sent: Sent) =>
  Effect.map(call(path, sent, { symbols }), ({ status, body }) => ({
    status,
    body: body ?? undefined,
  }));

export const post = (path: string, body: unknown, key = KEY) =>
  send(`${BASE}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

export const put = (target: string, bytes: Uint8Array<ArrayBuffer>) =>
  send(target.slice(new URL(target).origin.length), {
    method: "PUT",
    body: bytes,
  });

export const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null && name in value
    ? Object.entries(value).find(([key]) => key === name)?.[1]
    : undefined;

const text = (value: unknown): string =>
  typeof value === "string" ? value : "";

interface Started {
  readonly id: string;
  readonly putUrl: string;
}

export const startOne = (
  chunk: string,
  extra: Readonly<Record<string, unknown>> = {},
  options: Readonly<Record<string, unknown>> = {},
) =>
  Effect.gen(function* start() {
    const reply = yield* post("/symbol_sets/bulk_start_upload", {
      symbol_sets: [
        {
          chunk_id: chunk,
          content_hash: "abc1",
          content_length: UPLOAD.length,
          ...extra,
        },
      ],
      ...options,
    });
    expect(reply.status).toBe(201);
    const entry = field(field(reply.body, "id_map"), chunk);
    const started: Started = {
      id: text(field(entry, "symbol_set_id")),
      putUrl: text(field(entry, "presigned_put_url")),
    };
    return started;
  });

const UPLOAD_IDS = {
  upload_attempt_id: "0193f6d2-7c1e-7000-8000-00000000a001",
  upload_run_id: "0193f6d2-7c1e-7000-8000-00000000a002",
};

export const uploadOne = (chunk: string, hash = "abc1") =>
  Effect.gen(function* uploadSet() {
    const started = yield* startOne(chunk, { content_hash: hash }, UPLOAD_IDS);
    expect((yield* put(started.putUrl, UPLOAD)).status).toBe(200);
    const finished = yield* post("/symbol_sets/bulk_finish_upload", {
      ...UPLOAD_IDS,
      content_hashes: { [started.id]: hash },
    });
    expect(finished.status).toBe(200);
    return started;
  });

export const check = (body: Readonly<Record<string, unknown>>) =>
  post("/symbol_sets/bulk_check_upload", body);

export const storedSets = portableSql(
  "select ref, content_hash as hash from error_tracking_symbol_sets order by ref",
);

export const release = (hash: string) =>
  Effect.map(
    post("/releases", { hash_id: hash, version: hash, project: "shop" }),
    (reply) => text(field(reply.body, "id")),
  );

const decodeUsed = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ at: Timestamp })]),
);

export const secondsSinceUsed = (ref: string) =>
  Effect.gen(function* () {
    const [{ at }] = yield* decodeUsed(
      yield* portableSql(
        `select last_used as at from error_tracking_symbol_sets
          where project_id = 1 and ref = '${ref}'`,
      ),
    );
    return (Date.now() - DateTime.toEpochMillis(at)) / 1000;
  });

export const lastUsedHoursAgo = (hours: number) =>
  portableSql(
    `update error_tracking_symbol_sets
      set last_used = '${new Date(Date.now() - hours * 3_600_000).toISOString()}'`,
  );
