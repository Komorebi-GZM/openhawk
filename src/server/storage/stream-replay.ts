import { Data, Effect, Result, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import {
  chunkKey,
  isSessionId,
  ReplayStoreError,
  timePart,
} from "./replay-store.ts";
import type { ReplayStore } from "./replay-store.ts";
import type { BoundedStream } from "./send-bound.ts";
import { withTimeToSend } from "./send-bound.ts";
import type { SessionChunk } from "./snapshots.ts";
import { MAX_STREAM_ROW_BYTES } from "./stream-record.ts";

const encoder = new TextEncoder();

class InvalidRecordingInfo extends Data.TaggedError("InvalidRecordingInfo")<{
  readonly cause: unknown;
}> {}

export type RecordingInfo = Omit<SessionChunk, "body"> & {
  readonly objectKey: string;
};

const count = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }),
);
const storableMs = Schema.Finite.check(
  Schema.isBetween({
    minimum: -62_135_596_800_000,
    maximum: 253_402_300_800_000,
    exclusiveMaximum: true,
  }),
);
const metadataSchema = Schema.Struct({
  projectId: Schema.Int,
  sessionId: Schema.String,
  uuid: Schema.String,
  distinctId: Schema.String,
  objectKey: Schema.String,
  startMs: Schema.Finite,
  endMs: Schema.Finite,
  size: count,
  snapshotSource: Schema.String,
  snapshotLibrary: Schema.String,
  clockErrorMinutes: Schema.Int.check(
    Schema.isBetween({ minimum: -2_147_483_648, maximum: 2_147_483_647 }),
  ),
  firstUrl: Schema.NullOr(Schema.String),
  snapshots: Schema.NonEmptyArray(
    Schema.Struct({
      uuid: Schema.String.check(Schema.isGUID()),
      firstMs: storableMs,
      sessionFirstMs: storableMs,
      sessionLastMs: storableMs,
      clickCount: count,
      keypressCount: count,
      mouseActivityCount: count,
      consoleLogCount: count,
      consoleWarnCount: count,
      consoleErrorCount: count,
      activeMilliseconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      eventCount: count,
    }),
  ),
});
export const invalidInfo = (cause: unknown) =>
  new InvalidRecordingInfo({ cause });
const parse = Schema.decodeUnknownResult(Schema.fromJsonString(metadataSchema));
export const parseInfo = (text: string) =>
  Result.gen(function* parsed() {
    const info = yield* Result.mapError(parse(text), invalidInfo);
    const { projectId, sessionId, uuid, objectKey, startMs, endMs, size } =
      info;
    const prefix = `p/${projectId}/s/${sessionId}/${timePart(startMs)}-${timePart(Math.max(endMs, startMs))}-${uuid}-`;
    if (
      !isSessionId(sessionId) ||
      !objectKey.startsWith(prefix) ||
      !/^[a-f0-9]{64}$/u.test(
        objectKey.slice(prefix.length, prefix.length + 64),
      ) ||
      objectKey.slice(prefix.length + 64) !== `.${size}.jsonl.gz` ||
      size === 0 ||
      info.snapshots.some(
        ({ sessionFirstMs, sessionLastMs }) => sessionFirstMs > sessionLastMs,
      )
    ) {
      return yield* Result.fail(invalidInfo("Invalid recording reference"));
    }
    const checked: RecordingInfo = info;
    return checked;
  });

const MAX_HEAD_BYTES = 64 * 1024;
const STREAM_FIELD_BYTES = 4 * 1024;

const bytesOf = (value: unknown): number =>
  encoder.encode(JSON.stringify(value)).length;

const REPLAY_STAGE_MS = 15_000;

export const prepareReplay = (chunks: readonly SessionChunk[]) =>
  Effect.suspend(() =>
    Effect.fromResult(
      Result.gen(function* prepared() {
        const infos: RecordingInfo[] = [];
        for (const chunk of chunks) {
          const { body: _body, ...meta } = chunk;
          const info = { ...meta, objectKey: chunkKey(chunk) };
          const text = JSON.stringify(info);
          if (
            bytesOf({ ...info, snapshots: [] }) > MAX_HEAD_BYTES ||
            bytesOf(text) > MAX_STREAM_ROW_BYTES - STREAM_FIELD_BYTES
          ) {
            return yield* Result.fail(
              invalidInfo("Recording metadata is too large"),
            );
          }
          yield* parseInfo(text);
          infos.push(info);
        }
        return infos;
      }),
    ),
  );

const writeReplay = (
  store: ReplayStore["Service"],
  chunks: readonly SessionChunk[],
) =>
  Effect.suspend(() => {
    const deadline = performance.now() + REPLAY_STAGE_MS;
    return Effect.forEach(chunks, (chunk) => store.put(chunk, deadline), {
      concurrency: 4,
      discard: true,
    }).pipe(
      Effect.timeout(REPLAY_STAGE_MS),
      Effect.catchTag("TimeoutError", (cause) =>
        Effect.fail(new ReplayStoreError({ cause })),
      ),
    );
  });

export const streamAfterReplay = (
  stream: BoundedStream,
  store: ReplayStore["Service"],
  chunks: readonly SessionChunk[],
) => Effect.andThen(writeReplay(store, chunks), withTimeToSend(stream));

export const requestedSessions = (
  byDigest: ReadonlyMap<string, string>,
  replay: readonly IngestEvent[],
) => {
  const sessions = new Map<string, Set<string>>();
  for (const item of replay) {
    const id = item.properties["$session_id"];
    if (
      item.event === "$snapshot" &&
      typeof id === "string" &&
      isSessionId(id)
    ) {
      const ids = sessions.get(item.token) ?? new Set<string>();
      ids.add(id);
      sessions.set(item.token, ids);
    }
  }
  return sessions.size === 0
    ? null
    : Object.fromEntries(
        Array.from(byDigest, ([digest, token]) => [
          digest,
          [...(sessions.get(token) ?? [])],
        ]),
      );
};

export const snapshotSessions = (incoming: readonly IngestEvent[]) => [
  ...new Set(
    incoming.flatMap((item) => {
      const id = item.properties["$session_id"];
      return item.event === "$snapshot" &&
        typeof id === "string" &&
        isSessionId(id)
        ? [id]
        : [];
    }),
  ),
];
