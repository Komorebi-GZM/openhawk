import { Effect, Option, Schema } from "effect";
import { Base64 } from "effect/encoding";

import { decodeForgivingBase64 } from "../lib/base64.ts";
import { isoAt } from "../lib/time.ts";
import { invalidInput } from "./errors.ts";

export const RECORDING_ORDERS = [
  "duration",
  "recording_duration",
  "inactive_seconds",
  "active_seconds",
  "start_time",
  "console_error_count",
  "click_count",
  "keypress_count",
  "mouse_activity_count",
  "activity_score",
  "recording_ttl",
] as const;
export type RecordingOrder = Exclude<
  (typeof RECORDING_ORDERS)[number],
  "recording_duration"
>;

export const LISTABLE_ORDERS = RECORDING_ORDERS.filter(
  (order): order is RecordingOrder => order !== "recording_duration",
);

export const ORDER_DIRECTIONS = ["ASC", "DESC"] as const;

const FLOAT_ORDERS = new Set<RecordingOrder>([
  "active_seconds",
  "inactive_seconds",
  "activity_score",
]);

const isOrder = Schema.is(Schema.Literals(RECORDING_ORDERS));

export const orderParam = (value: string | null) => {
  if (value === null) {
    return Effect.succeed<RecordingOrder>("start_time");
  }
  if (!isOrder(value)) {
    return Effect.fail(
      invalidInput(
        `Input should be ${RECORDING_ORDERS.map((each) => `'${each}'`).join(", ")}.`,
        "order",
      ),
    );
  }
  return value === "recording_duration"
    ? Effect.fail(
        invalidInput(
          "Unable to resolve field: recording_duration. Did you mean: recording_ttl, duration?",
        ),
      )
    : Effect.succeed<RecordingOrder>(value);
};

export interface CursorPosition {
  readonly value: number;
  readonly sessionId: string;
}

const pythonFloat = (value: number): string => {
  const magnitude = Math.abs(value);
  if (magnitude !== 0 && (magnitude < 1e-4 || magnitude >= 1e16)) {
    return value
      .toExponential()
      .replace(/e(?<sign>[+-])(?<digits>\d)$/u, "e$<sign>0$<digits>");
  }
  return Number.isInteger(value) ? `${value}.0` : String(value);
};

const MICROS = 1_000_000;

const pythonIsoAt = (micros: number) => {
  const seconds = Math.floor(micros / MICROS);
  const fraction = micros - seconds * MICROS;
  const text = isoAt(seconds * 1000).slice(0, 19);
  return fraction === 0
    ? `${text}+00:00`
    : `${text}.${String(fraction).padStart(6, "0")}+00:00`;
};

const orderValueText = (order: RecordingOrder, value: number) => {
  if (order === "start_time") {
    return JSON.stringify(pythonIsoAt(value));
  }
  return FLOAT_ORDERS.has(order) ? pythonFloat(value) : String(value);
};

export const encodeCursor = (order: RecordingOrder, last: CursorPosition) =>
  Base64.encode(
    `{"order_value": ${orderValueText(order, last.value)}, "secondary_value": ${JSON.stringify(last.sessionId)}}`,
  );

const invalidCursor = () => invalidInput("Invalid cursor format.", "after");

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

const CursorValue = Schema.optionalKey(
  Schema.NullOr(Schema.Union([Schema.String, Schema.Finite])),
);
const CursorJson = Schema.fromJsonString(
  Schema.Struct({
    order_value: CursorValue,
    secondary_value: CursorValue,
    session_id: CursorValue,
  }),
);
const decodeCursorJson = Schema.decodeUnknownOption(CursorJson);

const utf8Text = Option.liftThrowable((bytes: Uint8Array): string =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
);

const base64Text = (base64: string): Option.Option<string> =>
  Option.flatMap(Option.getSuccess(decodeForgivingBase64(base64)), utf8Text);

const startMicros = (value: string | number) => {
  if (typeof value === "number") {
    return Effect.succeed(value * MICROS);
  }
  const text = value;
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/u.test(text) ? text : `${text}Z`;
  const millis = Date.parse(zoned);
  const fraction = /\.(?<digits>\d{1,6})/u.exec(text)?.groups?.["digits"];
  return Number.isNaN(millis) || !/^\d{4}-\d{2}-\d{2}/u.test(text)
    ? Effect.fail(
        invalidInput(
          "Cannot parse a date and time. Check your datetime values and their format.",
        ),
      )
    : Effect.succeed(
        Math.floor(millis / 1000) * MICROS +
          Number((fraction ?? "").padEnd(6, "0")),
      );
};

const numberValue = (value: string | number) =>
  typeof value === "number"
    ? Effect.succeed(value)
    : Effect.fail(invalidCursor());

export const decodeCursor = (after: string, order: RecordingOrder) =>
  Effect.gen(function* readCursor() {
    if (after === "") {
      return null;
    }
    const compact = after.replaceAll(/\s/gu, "");
    const parsed = (
      BASE64.test(compact) ? base64Text(compact) : Option.none()
    ).pipe(Option.flatMap(decodeCursorJson));
    if (Option.isNone(parsed)) {
      return yield* invalidCursor();
    }
    const fields = parsed.value;
    const value = fields.order_value;
    const sessionId = fields.secondary_value ?? fields.session_id;
    if (
      value === undefined ||
      value === null ||
      sessionId === undefined ||
      sessionId === null
    ) {
      return null;
    }
    return {
      value:
        order === "start_time"
          ? yield* startMicros(value)
          : yield* numberValue(value),
      sessionId: String(sessionId),
    } satisfies CursorPosition;
  });
