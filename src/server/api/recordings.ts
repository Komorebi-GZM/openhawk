import { Clock, Effect, Option, Schema } from "effect";
import { Digest } from "effect/crypto";
import { HttpServerResponse } from "effect/http";

import { Fold } from "../../fold/fold.ts";
import { Recordings } from "../../recordings/recordings.ts";
import { sessionIdOf } from "../../shared/session-ids.ts";
import { matches } from "../lib/ids.ts";
import { postHogIsoAt } from "../lib/time.ts";
import { eraseNowOrLater } from "../storage/replay-erasures.ts";
import type { StoredBlock } from "../storage/replay-store.ts";
import {
  committedBlock,
  isSessionId,
  ReplayStore,
} from "../storage/replay-store.ts";
import type { ProjectCaller } from "./envelope.ts";
import { conflict, invalidInput, notFound } from "./errors.ts";
import type { Queried } from "./pagination.ts";
import { laneOf } from "./query-slots.ts";
import { recordingBody, recordingExpiresAt } from "./recording-body.ts";
import { listQuery } from "./recording-list-query.ts";
import { listRecordings } from "./recording-list.ts";
import { recordingPerson } from "./recording-metadata.ts";
import { lengthPrefixed, snappyBlock } from "./snappy.ts";

const MAX_BLOB_KEYS = 100;

const MAX_RANGE_BYTES = 16 * 1024 * 1024;

const recordingNotFound = () => notFound("Recording not found");

export const RecordingId = Schema.String.annotate({
  description: "The recording's session ID.",
});

const recordingRow = (projectId: number, id: string) =>
  Effect.gen(function* findRecording() {
    const session = sessionIdOf(id);
    if (!isSessionId(session)) {
      return yield* recordingNotFound();
    }
    const row = yield* (yield* Recordings).get(projectId, session);
    if (Option.isNone(row)) {
      return yield* recordingNotFound();
    }
    const now = yield* Clock.currentTimeMillis;
    if (recordingExpiresAt(row.value) < now) {
      return yield* recordingNotFound();
    }
    return { ...row.value, now };
  });

const TRUE_VALUES = new Set([
  "t",
  "T",
  "y",
  "Y",
  "yes",
  "Yes",
  "YES",
  "true",
  "True",
  "TRUE",
  "on",
  "On",
  "ON",
  "1",
]);
const FALSE_VALUES = new Set([
  "f",
  "F",
  "n",
  "N",
  "no",
  "No",
  "NO",
  "false",
  "False",
  "FALSE",
  "off",
  "Off",
  "OFF",
  "0",
]);

const isSignedInteger = matches(
  Schema.String.check(Schema.isPattern(/^[+-]?\d+$/u)).pipe(
    Schema.brand("SignedInteger"),
  ),
);

type SnapshotsQuery =
  | { readonly kind: "sources" }
  | {
      readonly kind: "blocks";
      readonly start: number;
      readonly end: number;
      readonly version: string | undefined;
      readonly decompress: boolean;
    };

type SnapshotsRequest = Queried<
  | "source"
  | "start_blob_key"
  | "end_blob_key"
  | "sources_version"
  | "decompress"
>;

const snapshotsQuery = ({ query }: SnapshotsRequest) =>
  Effect.gen(function* parseQuery() {
    const source = query.source?.trim();
    if (source === "") {
      return yield* invalidInput("This field may not be blank.", "source");
    }
    const decompressParam = query.decompress;
    if (
      decompressParam !== undefined &&
      !TRUE_VALUES.has(decompressParam) &&
      !FALSE_VALUES.has(decompressParam)
    ) {
      return yield* invalidInput("Must be a valid boolean.", "decompress");
    }
    if (source !== undefined && source !== "blob_v2") {
      return yield* invalidInput(
        "Invalid source must be one of [blob_v2, None]",
      );
    }
    if (source === undefined) {
      return { kind: "sources" } satisfies SnapshotsQuery;
    }
    const start = query.start_blob_key?.trim() ?? "";
    const end = query.end_blob_key?.trim() ?? "";
    if (start === "" || end === "") {
      return yield* invalidInput(
        "Must provide both start blob key and end blob key",
      );
    }
    if (!isSignedInteger(start) || !isSignedInteger(end)) {
      return yield* invalidInput("Blob keys must be integers");
    }
    if (Number(end) - Number(start) > MAX_BLOB_KEYS) {
      return yield* invalidInput(
        `Cannot request more than ${MAX_BLOB_KEYS} blob keys at once`,
      );
    }
    return {
      kind: "blocks",
      start: Number(start),
      end: Number(end),
      version: query.sources_version?.trim(),
      decompress:
        decompressParam === undefined || TRUE_VALUES.has(decompressParam),
    } satisfies SnapshotsQuery;
  });

const sourcesVersion = (blocks: readonly StoredBlock[]) =>
  Effect.map(
    Digest.Digest.use((digest) =>
      digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(blocks.map((block) => block.key).join("\n")),
      ),
    ),
    (hex) => `${blocks.length}.${hex}`,
  );

const sourcesBody = (blocks: readonly StoredBlock[], version: string) => ({
  sources: blocks.map((block, index) => ({
    source: "blob_v2" as const,
    start_timestamp: postHogIsoAt(block.startMs),
    end_timestamp: postHogIsoAt(block.endMs),
    blob_key: String(index),
  })),
  sources_version: version,
  replay_proxy_token: null,
  block_token: null,
  block_token_expires_at: null,
});

const encoder = new TextEncoder();

const blocksResponse = (bodies: readonly string[], decompress: boolean) => {
  const headers = { "content-disposition": "inline" };
  if (decompress) {
    return HttpServerResponse.text(bodies.join("").replace(/\n+$/u, ""), {
      headers,
      contentType: "application/jsonl",
    });
  }
  const blocks = bodies.map((body) => snappyBlock(encoder.encode(body)));
  return HttpServerResponse.uint8Array(lengthPrefixed(blocks), {
    headers,
    contentType: "application/octet-stream",
  });
};

const VERSION = /^(?<count>0|[1-9]\d{0,8})\.[\da-f]{64}$/u;

const pinnedBlocks = (
  blocks: readonly StoredBlock[],
  version: string | undefined,
) =>
  Effect.gen(function* pinToVersion() {
    if (version === undefined) {
      return blocks;
    }
    const count = VERSION.exec(version)?.groups?.["count"];
    if (count === undefined) {
      return yield* invalidInput(
        "Must be a sources_version from this recording's sources",
        "sources_version",
      );
    }
    const prefix = blocks.slice(0, Number(count));
    if (
      prefix.length < Number(count) ||
      (yield* sourcesVersion(prefix)) !== version
    ) {
      return yield* conflict(
        "The recording's blocks changed since its sources were listed. List them again.",
      );
    }
    return prefix;
  });

type Project = ProjectCaller["Service"];

interface RecordingRequest {
  readonly params: { readonly id: string };
}

export const snapshotsAnswer = (
  request: RecordingRequest & SnapshotsRequest,
  { projectId }: Project,
) =>
  Effect.gen(function* snapshotsRequest() {
    const query = yield* snapshotsQuery(request);
    const { sessionId: session } = yield* recordingRow(
      projectId,
      request.params.id,
    );
    const replays = yield* ReplayStore;
    const recordings = yield* Recordings;
    const committed = yield* recordings.blockKeys(projectId, session);
    const blocks = committed.map((key) =>
      committedBlock(projectId, session, key),
    );
    if (query.kind === "sources") {
      return sourcesBody(blocks, yield* sourcesVersion(blocks));
    }
    const listed = yield* pinnedBlocks(blocks, query.version);
    if (listed.length === 0) {
      return yield* notFound("Session recording not found");
    }
    if (query.end >= listed.length || query.start < 0) {
      return yield* notFound("Block index out of range");
    }
    const range =
      query.end < query.start ? [] : listed.slice(query.start, query.end + 1);
    const bytes = range.reduce((total, block) => total + block.size, 0);
    if (bytes > MAX_RANGE_BYTES) {
      return yield* invalidInput(
        `Cannot request more than ${MAX_RANGE_BYTES} bytes of blocks at once`,
        "end_blob_key",
      );
    }
    const bodies = yield* replays.read(range);
    yield* recordingRow(projectId, session);
    return blocksResponse(bodies, query.decompress);
  });

export const getRecording = (projectId: number, id: string) =>
  Effect.gen(function* getOneRecording() {
    const row = yield* recordingRow(projectId, id);
    const { sessionId: session } = row;
    const [summary] = yield* (yield* Recordings).summaries(projectId, [
      session,
    ]);
    const person = yield* recordingPerson(projectId, row.distinctId, session);
    if (Option.isNone(person)) {
      return yield* recordingNotFound();
    }
    return recordingBody(
      row,
      Option.fromUndefinedOr(summary),
      person.value,
      row.now,
      null,
    );
  });

export const deleteRecording = (projectId: number, id: string) =>
  Effect.gen(function* deleteOneRecording() {
    const session = sessionIdOf(id);
    if (!isSessionId(session)) {
      return;
    }
    const replays = yield* ReplayStore;
    const fold = yield* Fold;
    const tombstoned = yield* fold.apply({
      _tag: "DeleteRecordings",
      projectId,
      sessionIds: [session],
    });
    yield* eraseNowOrLater(replays, tombstoned);
  });

export const listRecordingsAnswer = (_request: unknown, project: Project) =>
  Effect.flatMap(listQuery(project.url), (query) =>
    listRecordings({ ...project, lane: laneOf(project.caller) }, query),
  );

export const getRecordingAnswer = (
  { params }: RecordingRequest,
  { projectId }: Project,
) => getRecording(projectId, params.id);

export const deleteRecordingAnswer = (
  { params }: RecordingRequest,
  { projectId }: Project,
) => deleteRecording(projectId, params.id);
