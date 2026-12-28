import { Effect, Option, Predicate, Result, Schema } from "effect";

import { utf8Length } from "../lib/bytes.ts";
import { cleanProperties, cleanText } from "../lib/clean-text.ts";
import { isJsonRecord } from "../lib/json.ts";
import { isoAt } from "../lib/time.ts";
import { canonicalUuid } from "../lib/uuid.ts";
import {
  dropReason as sinkDropReason,
  warnDropped,
} from "../storage/dropped-events.ts";
import { isAiEvent } from "../storage/person-ops.ts";
import { storedProperties } from "../storage/stored-properties.ts";
import {
  decodeStreamRecord,
  MAX_STREAM_ROW_BYTES,
  streamRowBytes,
  propertiesJson,
} from "../storage/stream-record.ts";
import { nonEmptyText } from "../storage/values.ts";
import type { Options } from "./capture-v1-options.ts";
import { OPTION_PROPERTIES, readOptions } from "./capture-v1-options.ts";
import type { RequestMeta } from "./capture-v1-request.ts";
import { fail, isRfc3339 } from "./capture-v1-request.ts";
import { isCookieless } from "./cookieless.ts";
import { MAX_BATCH_EVENTS } from "./decode-body.ts";
import type { IngestEvent } from "./envelope.ts";
import { isEventUuid, MAX_FUTURE_MS } from "./envelope.ts";
import { normalizeEventProperties } from "./person-properties.ts";

const MAX_EVENT_NAME_BYTES = 200;
const MAX_DISTINCT_ID_BYTES = 200;

const ILLEGAL_DISTINCT_IDS = new Set([
  "0",
  "00000000-0000-0000-0000-000000000000",
  "[object object]",
  "anonymous",
  "anonymous-user",
  "backend",
  "distinct_id",
  "distinctid",
  "email",
  "false",
  "guest",
  "id",
  "nan",
  "none",
  "not_authenticated",
  "null",
  "system",
  "true",
  "undefined",
  "user",
]);

type ResultKind = "ok" | "drop" | "warning";

interface EventResult {
  readonly result: ResultKind;
  readonly details?: string;
  readonly duplicates_dropped?: number;
}

interface CaptureV1Batch {
  readonly events: readonly IngestEvent[];
  readonly results: Readonly<Record<string, EventResult>>;
}

const RawBatch = Schema.Struct({
  created_at: Schema.Unknown,
  batch: Schema.Array(Schema.Unknown),
});
const decodeRawBatch = Schema.decodeUnknownOption(RawBatch);

const kindOf = (value: unknown): string => {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
};

const fieldError = (field: string, value: unknown) =>
  fail(
    400,
    "request_parsing_error",
    value === undefined
      ? `Failed to parse request body: ${field} is missing.`
      : `Failed to parse request body: ${field} must be a string, got ${kindOf(value)}.`,
  );

const requiredString = (
  record: Readonly<Record<string, unknown>>,
  key: string,
  field: string,
) => {
  const value = record[key];
  return Predicate.isString(value)
    ? Effect.succeed(value)
    : Effect.fail(fieldError(field, value));
};

const optionalString = (
  record: Readonly<Record<string, unknown>>,
  key: string,
  field: string,
) => {
  const value = record[key];
  return Predicate.isString(value) || Predicate.isNullish(value)
    ? Effect.succeed(value ?? undefined)
    : Effect.fail(fieldError(field, value));
};

interface RawEvent {
  readonly event: string;
  readonly uuid: string;
  readonly distinctId: string;
  readonly timestamp: string;
  readonly sessionId: string | undefined;
  readonly windowId: string | undefined;
  readonly options: unknown;
  readonly properties: unknown;
}

const readEvent = Effect.fnUntraced(function* readEvent(
  item: unknown,
  index: number,
) {
  if (!isJsonRecord(item)) {
    return yield* fail(
      400,
      "request_parsing_error",
      `Failed to parse request body: batch[${index}] must be an object.`,
    );
  }
  const at = (name: string) => `batch[${index}].${name}`;
  return {
    event: yield* requiredString(item, "event", at("event")),
    uuid: (yield* requiredString(item, "uuid", at("uuid"))).trim(),
    distinctId: cleanText(
      (yield* requiredString(item, "distinct_id", at("distinct_id"))).trim(),
    ),
    timestamp: yield* requiredString(item, "timestamp", at("timestamp")),
    sessionId: yield* optionalString(item, "session_id", at("session_id")),
    windowId: yield* optionalString(item, "window_id", at("window_id")),
    options: item["options"],
    properties: item["properties"] === undefined ? {} : item["properties"],
  } satisfies RawEvent;
});

const dropReason = (event: RawEvent): string | undefined => {
  if (event.event === "$performance_event") {
    return "dropped_performance_event";
  }
  if (event.event === "$snapshot") {
    return "snapshot_requires_replay_endpoint";
  }
  if (event.event === "") {
    return "missing_event_name";
  }
  if (utf8Length(event.event) > MAX_EVENT_NAME_BYTES) {
    return "event_name_too_long";
  }
  if (event.distinctId === "") {
    return "missing_distinct_id";
  }
  if (utf8Length(event.distinctId) > MAX_DISTINCT_ID_BYTES) {
    return "distinct_id_too_large";
  }
  if (
    !isRfc3339(event.timestamp) ||
    Number.isNaN(Date.parse(event.timestamp))
  ) {
    return "invalid_event_timestamp";
  }
  if (!isJsonRecord(event.properties)) {
    return "malformed_event_properties";
  }
  return undefined;
};

const eventTime = (
  timestamp: string,
  skewCorrection: boolean,
  meta: RequestMeta,
  now: number,
): string => {
  const adjusted =
    Date.parse(timestamp) - (skewCorrection ? meta.clockSkewMs : 0);
  return isoAt(adjusted - now > MAX_FUTURE_MS ? now : adjusted);
};

const toProperties = (
  event: RawEvent,
  properties: Readonly<Record<string, unknown>>,
  options: Options,
  meta: RequestMeta,
  illegalId: boolean,
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...properties };
  for (const [option, property] of Object.entries(OPTION_PROPERTIES)) {
    const value = options.flags[option];
    if (value !== undefined) {
      out[property] = value;
    }
  }
  if (options.productTourId !== undefined) {
    out["$product_tour_id"] = options.productTourId;
  }
  if (event.sessionId !== undefined) {
    out["$session_id"] = event.sessionId;
  }
  if (event.windowId !== undefined) {
    out["$window_id"] = event.windowId;
  }
  if (illegalId) {
    out["$process_person_profile"] = false;
  }
  if (Option.isSome(meta.sdk)) {
    const [lib, version] = meta.sdk.value;
    const sentLib = out["$lib"];
    const hasLib = typeof sentLib === "string" && sentLib !== "";
    const hasVersion =
      typeof out["$lib_version"] === "string" && out["$lib_version"] !== "";
    if (!hasLib) {
      out["$lib"] = lib;
      out["$lib_version"] = version;
    } else if (sentLib === lib && !hasVersion) {
      out["$lib_version"] = version;
    }
  }
  return normalizeEventProperties(event.event, cleanProperties(out));
};

const rowProblem = (item: IngestEvent) =>
  propertiesJson(storedProperties(item.event, item.properties)).pipe(
    Result.flatMap((properties) =>
      decodeStreamRecord({
        kind: "event",
        request_index: 0,
        project_id: 1,
        uuid: item.uuid,
        event: item.event,
        distinct_id: item.distinctId,
        timestamp: item.timestamp,
        received_at: item.receivedAt,
        session_id: nonEmptyText(item.properties["$session_id"]) ?? null,
        properties,
      }),
    ),
    Result.match({
      onSuccess: (row) =>
        streamRowBytes(row) > MAX_STREAM_ROW_BYTES
          ? "event_too_big"
          : undefined,
      onFailure: () => "invalid_event" as const,
    }),
  );

const misrouted = (event: string, aiOnly: boolean) =>
  aiOnly && !isAiEvent(event) ? "misrouted_event" : undefined;

export const parseV1Batch = Effect.fnUntraced(function* parseV1Batch(
  payload: unknown,
  meta: RequestMeta,
  now: Date,
  aiOnly: boolean,
) {
  if (
    isJsonRecord(payload) &&
    Array.isArray(payload["batch"]) &&
    payload["batch"].length > MAX_BATCH_EVENTS
  ) {
    return yield* fail(413, "payload_too_large", "too many events in batch");
  }
  const envelope = decodeRawBatch(payload);
  if (Option.isNone(envelope)) {
    return yield* fail(
      400,
      "request_parsing_error",
      isJsonRecord(payload) && "batch" in payload
        ? "Failed to parse request body: batch must be an array."
        : "Failed to parse request body: batch is missing.",
    );
  }
  const createdAt = yield* requiredString(
    { created_at: envelope.value.created_at },
    "created_at",
    "created_at",
  );
  const items = envelope.value.batch;
  if (items.length === 0) {
    return yield* fail(400, "empty_batch", "request batch is empty");
  }
  if (!isRfc3339(createdAt) || Number.isNaN(Date.parse(createdAt))) {
    return yield* fail(
      400,
      "invalid_batch",
      `invalid batch: created_at is not valid RFC 3339: ${createdAt}`,
    );
  }
  const raw: RawEvent[] = [];
  for (const [index, item] of items.entries()) {
    raw.push(yield* readEvent(item, index));
  }
  const receivedAt = isoAt(now.getTime());
  const results: Record<string, EventResult> = {};
  const duplicates = new Map<string, number>();
  const events: IngestEvent[] = [];
  for (const event of raw) {
    if (event.uuid === "") {
      return yield* fail(
        400,
        "missing_event_uuid",
        "event submitted without a uuid",
      );
    }
    if (!isEventUuid(event.uuid)) {
      return yield* fail(
        400,
        "invalid_event_uuid",
        `event uuid is not valid: ${event.uuid}`,
      );
    }
    const uuid = canonicalUuid(event.uuid);
    if (Object.hasOwn(results, uuid)) {
      duplicates.set(uuid, (duplicates.get(uuid) ?? 0) + 1);
      continue;
    }
    const reason = dropReason(event) ?? misrouted(event.event, aiOnly);
    const options =
      reason === undefined ? readOptions(event.options) : undefined;
    if (reason !== undefined || options === undefined) {
      results[uuid] = { result: "drop", details: reason ?? "invalid_options" };
      continue;
    }
    const illegalId = ILLEGAL_DISTINCT_IDS.has(event.distinctId.toLowerCase());
    const properties = toProperties(
      event,
      isJsonRecord(event.properties) ? event.properties : {},
      options,
      meta,
      illegalId,
    );
    const item: IngestEvent = {
      token: meta.token,
      uuid,
      event: event.event,
      distinctId: event.distinctId,
      properties,
      timestamp: eventTime(
        event.timestamp,
        options.flags["disable_skew_correction"] !== true,
        meta,
        now.getTime(),
      ),
      receivedAt,
      clockSkewMs: meta.clockSkewMs,
    };
    if (isCookieless(item)) {
      results[uuid] = { result: "drop", details: "cookieless_unsupported" };
      continue;
    }
    const issue = sinkDropReason(item) ?? rowProblem(item);
    if (issue !== undefined) {
      results[uuid] = { result: "drop", details: issue };
      continue;
    }
    results[uuid] = illegalId
      ? { result: "warning", details: "person_processing_disabled" }
      : { result: "ok" };
    events.push(item);
  }
  yield* warnDropped([
    ...Object.values(results).flatMap(({ result, details }) =>
      result === "drop" && details !== undefined ? [details] : [],
    ),
    ...[...duplicates.values()].flatMap((count) =>
      Array.from({ length: count }, () => "duplicate"),
    ),
  ]);
  for (const [uuid, count] of duplicates) {
    const result = results[uuid];
    if (result !== undefined) {
      results[uuid] = { ...result, duplicates_dropped: count };
    }
  }
  return { events, results } satisfies CaptureV1Batch;
});
