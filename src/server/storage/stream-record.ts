import { Data, Result } from "effect";

import { fitsCodePoints, within } from "../ingest/indexed-links.ts";

class InvalidStreamRecord extends Data.TaggedError("InvalidStreamRecord")<{
  readonly message: string;
}> {}

const invalid = (message: string) =>
  Result.fail(new InvalidStreamRecord({ message }));

export const REPLAY_CLEANUP = '{"cleanup":true}';

export type StreamRecord = {
  readonly project_id: number;
  readonly uuid: string;
  readonly event: string;
  readonly distinct_id: string;
  readonly properties: string;
  readonly timestamp: string;
  readonly received_at: string;
  readonly session_id: string | null;
  readonly fingerprint?: string | null;
  readonly kind: "event" | "recording";
  readonly request_index: number;
  readonly process_person?: boolean | null;
};

export interface StreamOrigin {
  readonly project_id: number;
  readonly distinct_id: string | null;
  readonly received_at: string | null;
}

export const STREAM_FIELDS = [
  { name: "project_id", type: "int64", required: true },
  { name: "uuid", type: "string", required: true },
  { name: "event", type: "string", required: true },
  { name: "distinct_id", type: "string", required: true },
  { name: "properties", type: "string", required: true },
  { name: "timestamp", type: "timestamp", required: true },
  { name: "received_at", type: "timestamp", required: true },
  { name: "session_id", type: "string", required: false },
  { name: "fingerprint", type: "string", required: false },
  { name: "kind", type: "string", required: true },
  { name: "request_index", type: "int64", required: true },
  { name: "process_person", type: "bool", required: false },
] as const satisfies readonly {
  name: keyof StreamRecord;
  type: string;
  required: boolean;
}[];

export const PIPELINES_MESSAGE_BYTES = 1_000_000;
const STREAM_ROW_HEADROOM_BYTES = 16 * 1024;
export const MAX_STREAM_ROW_BYTES =
  PIPELINES_MESSAGE_BYTES - STREAM_ROW_HEADROOM_BYTES;
export const MAX_STREAM_SEND_BYTES = MAX_STREAM_ROW_BYTES + 2;

const rowEncoder = new TextEncoder();
export const streamRowBytes = (row: StreamRecord): number =>
  rowEncoder.encode(JSON.stringify(row)).byteLength;

export const checkStreamNumbers = (
  fields: Readonly<Record<string, unknown>>,
) => {
  for (const field of STREAM_FIELDS) {
    if (field.type === "int64" && !Number.isSafeInteger(fields[field.name])) {
      return invalid(`Invalid ${field.type} column ${field.name}`);
    }
  }
  return Result.void;
};

const text = (input: unknown): input is string =>
  typeof input === "string" && !input.includes("\0") && input.isWellFormed();
export const checkActor = (id: string) =>
  !text(id) || !id.trim() || !within(id, 800) || !fitsCodePoints(id, 200)
    ? invalid("Invalid actor ID")
    : Result.void;

export const checkRecordingSession = (value: unknown) =>
  !text(value) || !within(value, 70) || !/^[a-zA-Z0-9-]{1,70}$/u.test(value)
    ? invalid("Invalid recording session")
    : Result.void;

const instant = (input: unknown): input is string =>
  text(input) &&
  /^\d{4}-/u.test(input) &&
  !input.startsWith("0000") &&
  Number.isFinite(Date.parse(input)) &&
  new Date(input).toISOString() === input;

export const propertiesJson = (
  value: unknown,
): Result.Result<string, InvalidStreamRecord> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid("Expected properties object");
  }
  const check = { failed: false };
  const json = JSON.stringify(value, (key, item: unknown) => {
    check.failed ||=
      !text(key) ||
      (typeof item === "string" && !text(item)) ||
      (typeof item === "number" && !Number.isFinite(item));
    return check.failed ? undefined : item;
  });
  return check.failed ? invalid("Invalid property") : Result.succeed(json);
};

const checkProperties = (properties: string) =>
  Result.try({
    try: (): unknown => JSON.parse(properties),
    catch: (error) => {
      if (error instanceof SyntaxError) {
        return new InvalidStreamRecord({ message: "Invalid properties JSON" });
      }
      throw error;
    },
  }).pipe(Result.flatMap(propertiesJson));

export const originOf = ({
  project_id: projectId,
  distinct_id: distinctId,
  received_at: receivedAt,
}: Readonly<Record<string, unknown>>): StreamOrigin | undefined =>
  typeof projectId === "number" && Number.isSafeInteger(projectId)
    ? {
        project_id: projectId,
        distinct_id: text(distinctId) ? distinctId : null,
        received_at: instant(receivedAt) ? receivedAt : null,
      }
    : undefined;

export const decodeStreamRecord = (value: unknown) =>
  Result.gen(function* decode() {
    if (value === null || typeof value !== "object") {
      return yield* invalid("Expected stream record");
    }
    const fields: Record<string, unknown> = Object.fromEntries(
      Object.entries(value),
    );
    const {
      project_id,
      uuid,
      event,
      distinct_id,
      properties,
      timestamp,
      received_at,
      session_id = null,
      fingerprint = null,
      kind,
      request_index,
      process_person,
    } = fields;
    if (
      typeof project_id !== "number" ||
      !Number.isSafeInteger(project_id) ||
      project_id < 1 ||
      typeof request_index !== "number" ||
      !Number.isSafeInteger(request_index) ||
      request_index < 0 ||
      !text(uuid) ||
      !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u.test(
        uuid,
      ) ||
      (kind === "recording" &&
        uuid === "00000000-0000-0000-0000-000000000000") ||
      !text(event) ||
      event === "" ||
      event === "$snapshot" ||
      !text(distinct_id) ||
      !distinct_id.trim() ||
      !instant(timestamp) ||
      !instant(received_at) ||
      !text(properties) ||
      (fingerprint !== null && !text(fingerprint)) ||
      (session_id !== null && !text(session_id)) ||
      (kind !== "event" && kind !== "recording") ||
      (kind === "recording" && event !== "$recording_info") ||
      (kind === "recording" && (session_id === null || session_id === ""))
    ) {
      return yield* invalid("Invalid stream fields");
    }
    yield* checkActor(distinct_id);
    if (!within(event) || (fingerprint !== null && !within(fingerprint, 128))) {
      return yield* invalid("Oversized event index field");
    }
    yield* checkProperties(properties);
    if (kind === "recording") {
      yield* checkRecordingSession(session_id);
    }
    const record: StreamRecord = {
      ...(kind === "event" && typeof process_person === "boolean"
        ? { process_person }
        : {}),
      project_id,
      uuid,
      event,
      distinct_id,
      properties,
      timestamp,
      received_at,
      session_id,
      fingerprint,
      kind,
      request_index,
    };
    return record;
  });
