import { createHash } from "node:crypto";

import { Cause, Context, Data, Effect, Option, Schema } from "effect";

import { matches } from "../lib/ids.ts";
import type { Blobs } from "./blobs.ts";
import { charge, deleteKeys, listUpTo, MAX_PAGE } from "./blobs.ts";
import type { GzipError } from "./gzip.ts";
import { gunzipText, gzipText } from "./gzip.ts";

export class ReplayStoreError extends Data.TaggedError("ReplayStoreError")<{
  readonly cause: unknown;
}> {}

export interface SnapshotChunk {
  readonly projectId: number;
  readonly sessionId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly uuid: string;
  readonly body: string;
}

export interface StoredBlock {
  readonly key: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly size: number;
}

export interface SessionRef {
  readonly projectId: number;
  readonly sessionId: string;
}

export class ReplayStore extends Context.Service<
  ReplayStore,
  {
    readonly put: (
      chunk: SnapshotChunk,
      deadline?: number,
    ) => Effect.Effect<void, ReplayStoreError>;
    readonly read: (
      blocks: readonly StoredBlock[],
    ) => Effect.Effect<string[], ReplayStoreError>;
    readonly deleteSessions: (
      sessions: readonly SessionRef[],
    ) => Effect.Effect<DeletedSessions, ReplayStoreError>;
    readonly deleteProjectPage: (
      projectId: number,
    ) => Effect.Effect<number, ReplayStoreError>;
  }
>()("openhawk/ReplayStore") {}

export const isSessionId = matches(
  Schema.String.check(Schema.isPattern(/^[\dA-Za-z-]{1,70}$/u)).pipe(
    Schema.brand("SessionId"),
  ),
);

const TIME_DIGITS = 13;
const MAX_TIME = 10 ** TIME_DIGITS - 1;

const projectPrefix = (projectId: number): string => `p/${projectId}/`;

const sessionPrefix = (projectId: number, sessionId: string): string =>
  `${projectPrefix(projectId)}s/${sessionId}/`;

export const timePart = (ms: number): string =>
  String(Math.min(Math.max(Math.trunc(ms), 0), MAX_TIME)).padStart(
    TIME_DIGITS,
    "0",
  );

const encoder = new TextEncoder();

const chunkName = (chunk: SnapshotChunk): string =>
  `${timePart(chunk.startMs)}-${timePart(Math.max(chunk.endMs, chunk.startMs))}-${chunk.uuid}-${createHash("sha256").update(chunk.body).digest("hex")}.${encoder.encode(chunk.body).byteLength}.jsonl.gz`;

const NAME =
  /^(?<start>\d{13})-(?<end>\d{13})-[\dA-Za-z-]+\.(?<size>\d+)\.jsonl\.gz$/u;

const parseBlockKey = (
  key: string,
  prefix: string,
): StoredBlock | undefined => {
  const groups = NAME.exec(key.slice(prefix.length))?.groups;
  return groups?.["start"] === undefined
    ? undefined
    : {
        key,
        startMs: Number(groups["start"]),
        endMs: Number(groups["end"]),
        size: Number(groups["size"]),
      };
};

export const committedBlock = (
  projectId: number,
  sessionId: string,
  key: string,
): StoredBlock => {
  const prefix = sessionPrefix(projectId, sessionId);
  const block = key.startsWith(prefix) ? parseBlockKey(key, prefix) : undefined;
  if (!block) {
    throw new Error("Invalid committed recording block");
  }
  return block;
};

export const chunkKey = (chunk: SnapshotChunk): string =>
  `${sessionPrefix(chunk.projectId, chunk.sessionId)}${chunkName(chunk)}`;

const READ_CONCURRENCY = 4;

const call = charge((cause) => new ReplayStoreError({ cause }));

const PUT_ATTEMPT_MS = 4000;
const PUT_ATTEMPTS = 2;

const putAttempt = (
  blobs: Blobs,
  key: string,
  bytes: Uint8Array,
  attemptMs: number,
) =>
  call(blobs.put(key, bytes)).pipe(
    Effect.timeout(attemptMs),
    Effect.catchTag("TimeoutError", (cause) =>
      Effect.fail(new ReplayStoreError({ cause })),
    ),
  );

const putWithRetry = (
  blobs: Blobs,
  key: string,
  bytes: Uint8Array,
  attemptMs: number,
  deadline: number | undefined,
) =>
  Effect.suspend(() => {
    const started = performance.now();
    return putAttempt(blobs, key, bytes, attemptMs).pipe(
      Effect.catchTag("ReplayStoreError", (first) => {
        const now = performance.now();
        const retry = deadline === undefined || deadline - now >= attemptMs;
        const logged = Effect.logWarning(
          retry
            ? "replay put failed, retrying once"
            : "replay put failed, no time left to retry",
          {
            stage: "r2put",
            attempt: 1,
            of: PUT_ATTEMPTS,
            reason: Cause.isTimeoutError(first.cause) ? "timeout" : "error",
            ms: Math.round(now - started),
            ...(deadline === undefined
              ? {}
              : { remainingMs: Math.round(deadline - now) }),
            bytes: bytes.byteLength,
            cause: String(first.cause),
          },
        );
        return retry
          ? logged.pipe(
              Effect.andThen(putAttempt(blobs, key, bytes, attemptMs)),
            )
          : logged.pipe(Effect.andThen(Effect.fail(first)));
      }),
    );
  });

const fromGzip = (error: GzipError) =>
  new ReplayStoreError({ cause: error.cause });

const readBlocks = (blobs: Blobs, blocks: readonly StoredBlock[]) =>
  Effect.forEach(
    blocks,
    (block) =>
      Effect.gen(function* readBlock() {
        const object = yield* call(blobs.get(block.key));
        if (Option.isNone(object)) {
          yield* Effect.logWarning("recording block missing", {
            block: block.key.slice(block.key.lastIndexOf("/") + 1),
          });
          return "";
        }
        return yield* gunzipText(object.value).pipe(Effect.mapError(fromGzip));
      }),
    { concurrency: READ_CONCURRENCY },
  );

interface DeletedSessions {
  readonly objects: number;
  readonly emptied: readonly SessionRef[];
}

export const MAX_DELETED_OBJECTS = 10_000;

const deleteSessionObjects = Effect.fn("ReplayStore.deleteSessions")(
  function* deleteObjects(
    blobs: Blobs,
    sessions: readonly SessionRef[],
    pageSize: number,
    maxObjects: number,
  ) {
    const keys: string[] = [];
    const emptied: SessionRef[] = [];
    for (const session of sessions) {
      if (keys.length >= maxObjects) {
        break;
      }
      const listed = yield* listUpTo(
        blobs,
        sessionPrefix(session.projectId, session.sessionId),
        pageSize,
        { max: maxObjects - keys.length, listed: keys.length },
        call,
      );
      keys.push(...listed.objects.map((object) => object.key));
      if (listed.complete) {
        emptied.push(session);
      }
    }
    yield* deleteKeys(blobs, keys, call);
    const deleted: DeletedSessions = { objects: keys.length, emptied };
    return deleted;
  },
);

export const bucketReplayStore = (
  blobs: Blobs,
  pageSize = MAX_PAGE,
  maxDeletedObjects = MAX_DELETED_OBJECTS,
  putAttemptMs = PUT_ATTEMPT_MS,
): ReplayStore["Service"] =>
  ReplayStore.of({
    put: (chunk, deadline) =>
      gzipText(chunk.body).pipe(
        Effect.mapError(fromGzip),
        Effect.flatMap((bytes) =>
          putWithRetry(blobs, chunkKey(chunk), bytes, putAttemptMs, deadline),
        ),
      ),
    read: (blocks) => readBlocks(blobs, blocks),
    deleteSessions: (sessions) =>
      deleteSessionObjects(blobs, sessions, pageSize, maxDeletedObjects),
    deleteProjectPage: (projectId) =>
      call(
        blobs.list({ prefix: projectPrefix(projectId), limit: pageSize }),
      ).pipe(
        Effect.flatMap((page) => {
          const keys = page.objects.map((object) => object.key);
          return Effect.as(deleteKeys(blobs, keys, call), keys.length);
        }),
      ),
  });
