import { DateTime, Effect, Option, Schema } from "effect";

import { cleanProperties, cleanText } from "../lib/clean-text.ts";
import { newUuid } from "../lib/ids.ts";
import { asJsonRecord, JsonRecord } from "../lib/json.ts";
import { isoAt } from "../lib/time.ts";
import { canonicalUuid } from "../lib/uuid.ts";
import { offsetDateTime } from "./iso8601.ts";
import type { Origin } from "./origin.ts";
import { normalizeEventProperties } from "./person-properties.ts";

export interface IngestEvent {
  readonly token: string;
  readonly uuid: string;
  readonly event: string;
  readonly distinctId: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly timestamp: string;
  readonly receivedAt: string;
  readonly clockSkewMs?: number;
  readonly origin?: Origin;
}

const optional = <Field extends Schema.Top>(schema: Field) =>
  Schema.optional(Schema.NullOr(schema));

// https://docs.rs/uuid/1.11.0/uuid/struct.Uuid.html#method.parse_str
const EVENT_UUID =
  /^(?:urn:uuid:)?(?<hex>[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}|[\da-f]{32})$|^\{(?<braced>[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\}$/iu;

export const isEventUuid = (text: string) => EVENT_UUID.test(text);

const EventUuid = Schema.String.check(Schema.isPattern(EVENT_UUID));

const NO_UUID = "";

export const RawEngage = Schema.Struct({
  uuid: optional(Schema.Union([Schema.Literal(NO_UUID), EventUuid])),
  distinct_id: Schema.optional(Schema.Unknown),
  $distinct_id: Schema.optional(Schema.Unknown),
  properties: Schema.optional(JsonRecord),
  timestamp: optional(Schema.String),
  offset: optional(Schema.Finite),
  api_key: optional(Schema.String),
  token: optional(Schema.String),
  $token: optional(Schema.String),
  $set: optional(JsonRecord),
  $set_once: optional(JsonRecord),
  sent_at: Schema.optional(Schema.Unknown),
});

export const RawEvent = Schema.Struct({
  ...RawEngage.fields,
  event: Schema.String,
});
export type RawEvent = typeof RawEvent.Type;

const MAX_DISTINCT_ID_CHARS = 200;

const present = (value: unknown): boolean =>
  value !== undefined && value !== null;

const codePointPrefix = (text: string, max: number): string => {
  let end = 0;
  let count = 0;
  for (const char of text) {
    if (count === max) {
      return text.slice(0, end);
    }
    end += char.length;
    count += 1;
  }
  return text;
};

export const distinctIdOf = (raw: RawEvent): string | undefined => {
  const root = present(raw.distinct_id) ? raw.distinct_id : raw.$distinct_id;
  const value = present(root) ? root : raw.properties?.["distinct_id"];
  if (!present(value)) {
    return undefined;
  }
  const text = cleanText(
    typeof value === "string" ? value : JSON.stringify(value),
  );
  if (text.trim() === "") {
    return undefined;
  }
  return codePointPrefix(text, MAX_DISTINCT_ID_CHARS);
};

export interface CheckedEvent {
  readonly raw: RawEvent;
  readonly distinctId: string;
}

export interface CaptureRequest {
  readonly token: string;
  readonly sentAt: string | undefined;
  readonly events: readonly CheckedEvent[];
}

const MAX_EVENT_NAME_LENGTH = 200;
const HIGH_SURROGATE = /[\uD800-\uDBFF]/u;

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;
const HOUR_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?[+-]\d{2}$/u;
const UNIX_TIME = /^(?:\d{10}|\d{13}|\d{19})$/u;

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
const WEEKDAY = "(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*";
const WHOLE_DAY = new RegExp(
  `^(?:${[
    String.raw`(?:\d{4}|[+-]\d{6})-\d{1,2}-\d{1,2}`,
    String.raw`\d{4}-${MONTH}-\d{1,2}`,
    String.raw`\d{1,2}-${MONTH}-\d{2,4}`,
    String.raw`\d{1,2}([/.])\d{1,2}\1\d{2,4}`,
    String.raw`\d{4}([/.])\d{1,2}\2\d{1,2}`,
    String.raw`(?:${WEEKDAY},?\s+)?(?:${MONTH}\.?\s+\d{1,2}|\d{1,2}\s+${MONTH}),?\s+(?:\d{2,4}(?!:)|\d{1,2}:\S+(?:\s+\S+)?\s+\d{4})`,
  ].join("|")})`,
  "iu",
);

const dateOf = (text: string): number => {
  if (UNIX_TIME.test(text)) {
    return Number(text.slice(0, 13).padEnd(13, "0"));
  }
  return WHOLE_DAY.test(text)
    ? Date.parse(HOUR_OFFSET.test(text) ? `${text}:00` : text)
    : Number.NaN;
};

const parseTime = (
  value: string | undefined,
  now: number,
): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const time = dateOf(value);
  if (Number.isNaN(time)) {
    return undefined;
  }
  return DATE_ONLY.test(value) ? time + (now % DAY_MS) : time;
};

export const MAX_FUTURE_MS = 23 * 60 * 60 * 1000;

export const recordingSentAt = (request: CaptureRequest): CaptureRequest => {
  const first = request.events[0]?.raw.sent_at;
  return typeof first === "string" && offsetDateTime(first) !== undefined
    ? { ...request, sentAt: first }
    : request;
};

const INTEGER = /^[+-]?\d+$/u;
const FIRST_VALID_SENT_AT = Date.UTC(2021, 0, 1);
const LAST_VALID_SENT_AT = Date.UTC(10_000, 0, 1);

export const querySentAt = (query: URLSearchParams): number | undefined => {
  const value = query.get("_") ?? query.get("sent_at");
  if (value === null || !INTEGER.test(value)) {
    return undefined;
  }
  const time = Number(value);
  return time >= FIRST_VALID_SENT_AT && time < LAST_VALID_SENT_AT
    ? time
    : undefined;
};

// https://docs.rs/chrono/0.4/chrono/struct.DateTime.html#associatedconstant.MIN_UTC
const FIRST_CHRONO_TIME = Date.UTC(-262_143, 0, 1);
const AFTER_CHRONO_TIME = Date.UTC(262_143, 0, 1);

const claimedTime = (
  raw: RawEvent,
  sentAt: number | undefined,
  now: number,
): number => {
  if (raw.offset !== undefined && raw.offset !== null) {
    const time = now - raw.offset;
    if (time >= FIRST_CHRONO_TIME && time < AFTER_CHRONO_TIME) {
      return time;
    }
  }
  const stamped = parseTime(raw.timestamp ?? undefined, now);
  if (stamped === undefined) {
    return now;
  }
  return sentAt === undefined ? stamped : stamped + (now - sentAt);
};

const eventTime = (
  raw: RawEvent,
  sentAt: number | undefined,
  now: number,
): number => {
  const time = claimedTime(raw, sentAt, now);
  if (time - now > MAX_FUTURE_MS) {
    return now;
  }
  const inRange = Option.exists(DateTime.make(time), (date) => {
    const year = DateTime.getPartUtc(date, "year");
    return year >= 1 && year <= 9999;
  });
  return inRange ? time : 0;
};

const withPersonProps = (raw: RawEvent): Record<string, unknown> => {
  const properties: Record<string, unknown> = { ...raw.properties };
  if (raw.$set !== undefined && raw.$set !== null) {
    properties["$set"] = { ...asJsonRecord(properties["$set"]), ...raw.$set };
  }
  if (raw.$set_once !== undefined && raw.$set_once !== null) {
    properties["$set_once"] = {
      ...asJsonRecord(properties["$set_once"]),
      ...raw.$set_once,
    };
  }
  return properties;
};

const eventName = (raw: string) => {
  const name = cleanText(raw);
  return HIGH_SURROGATE.test(name.charAt(MAX_EVENT_NAME_LENGTH - 1))
    ? name.slice(0, MAX_EVENT_NAME_LENGTH - 1)
    : name.slice(0, MAX_EVENT_NAME_LENGTH);
};

export const normalize = (
  request: CaptureRequest,
  now: Date,
  queriedSentAt?: number,
) => {
  const sentAt = offsetDateTime(request.sentAt) ?? queriedSentAt;
  const receivedAt = isoAt(now.getTime());
  return Effect.forEach(request.events, ({ raw, distinctId }) =>
    Effect.map(
      Option.match(
        Option.filter(
          Option.fromNullishOr(raw.uuid),
          (uuid) => uuid !== NO_UUID,
        ),
        {
          onNone: () => newUuid,
          onSome: (uuid) =>
            Effect.succeed(isEventUuid(uuid) ? canonicalUuid(uuid) : uuid),
        },
      ),
      (uuid): IngestEvent => {
        const clock =
          raw.properties?.["$ignore_sent_at"] === true ? undefined : sentAt;
        const event = eventName(raw.event);
        const properties =
          event === "$snapshot"
            ? withPersonProps(raw)
            : cleanProperties(withPersonProps(raw));
        return {
          token: request.token,
          uuid,
          event,
          distinctId,
          properties: normalizeEventProperties(event, properties),
          timestamp: isoAt(eventTime(raw, clock, now.getTime())),
          receivedAt,
          ...(sentAt === undefined
            ? {}
            : { clockSkewMs: sentAt - now.getTime() }),
        };
      },
    ),
  );
};
