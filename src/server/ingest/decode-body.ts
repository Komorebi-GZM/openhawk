import { ByteSize, Data, Effect, Result } from "effect";
import { HttpIncomingMessage, HttpServerError } from "effect/http";
import type { HttpServerRequest } from "effect/http";

import { decodeForgivingBase64 } from "../lib/base64.ts";
import { decompressWithin } from "../lib/compression.ts";
import { inflateLzString, LzStringTooLarge } from "../lib/lz-string.ts";
import { isAiEvent } from "../storage/person-ops.ts";
import { MAX_STREAM_ROW_BYTES } from "../storage/stream-record.ts";
import type { IngestError } from "./errors.ts";
import { BadRequest, PayloadTooLarge } from "./errors.ts";
import { MERGED_ID_KEYS } from "./person-properties.ts";

export const MAX_BODY_BYTES = 6 * 1024 * 1024;
export const MAX_V1_DECOMPRESSED_BYTES = 6 * 1024 * 1024;
export const MAX_BATCH_EVENTS = 2000;
const MAX_REPLAY_UNCOMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_REPLAY_BODY_BYTES = MAX_REPLAY_UNCOMPRESSED_BYTES + 64 * 1024;

interface IntakeLimits {
  readonly bodyBytes: number;
  readonly uncompressedBytes: number;
}

export const EVENT_LIMITS: IntakeLimits = {
  bodyBytes: MAX_BODY_BYTES,
  uncompressedBytes: MAX_BODY_BYTES,
};

export const REPLAY_LIMITS: IntakeLimits = {
  bodyBytes: MAX_REPLAY_BODY_BYTES,
  uncompressedBytes: MAX_REPLAY_UNCOMPRESSED_BYTES,
};
export const MAX_EVENT_BYTES = MAX_STREAM_ROW_BYTES;
export const EVENT_TOO_LARGE = "Event rejected by kafka during send";

// Bounds nesting before JSON.parse so a body cannot build millions of containers.
export const MAX_JSON_DEPTH = 128;
export const MAX_JSON_CONTAINERS = 200_000;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACE = 0x7d;
const CLOSE_BRACKET = 0x5d;

const jsonShapeError = (text: string): string | undefined => {
  let depth = 0;
  let containers = 0;
  let inString = false;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.codePointAt(at);
    if (inString) {
      if (code === BACKSLASH) {
        at += 1;
      } else if (code === QUOTE) {
        inString = false;
      }
    } else if (code === QUOTE) {
      inString = true;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      depth += 1;
      containers += 1;
      if (depth > MAX_JSON_DEPTH) {
        return `nesting deeper than ${MAX_JSON_DEPTH} levels`;
      }
      if (containers > MAX_JSON_CONTAINERS) {
        return `more than ${MAX_JSON_CONTAINERS} objects and arrays`;
      }
    } else if ((code === CLOSE_BRACE || code === CLOSE_BRACKET) && depth > 0) {
      depth -= 1;
    }
  }
  return undefined;
};

const MAYBE_INEXACT = /\d{16}|[eE][+-]?\d{3}/u;
const DISTINCT_ID_KEYS: ReadonlySet<string> = new Set([
  "distinct_id",
  "$distinct_id",
]);
const NO_KEYS: ReadonlySet<string> = new Set();
const INTEGER = /^-?\d+$/u;

const segment = (holder: object, key: string) => {
  if (Array.isArray(holder)) {
    return `[${key}]`;
  }
  return /^[A-Za-z_$][\w$]*$/u.test(key)
    ? `.${key}`
    : `[${JSON.stringify(key)}]`;
};

class JsonRefused extends Data.TaggedError("JsonRefused")<{
  readonly reason: "syntax" | "shape" | "range";
  readonly message: string;
}> {}

const AI_ID_KEYS = [
  "$ai_trace_id",
  "$ai_parent_id",
  "$ai_span_id",
  "$ai_generation_id",
  "$ai_session_id",
];

const exactIdKeys = (event: object): readonly string[] => {
  if (!("event" in event) || typeof event.event !== "string") {
    return [];
  }
  const merged = MERGED_ID_KEYS.get(event.event);
  if (merged !== undefined) {
    return [merged];
  }
  return isAiEvent(event.event) ? AI_ID_KEYS : [];
};

const parseWithRange = (text: string, exactIds: ReadonlySet<string>) => {
  if (!MAYBE_INEXACT.test(text)) {
    const value: unknown = JSON.parse(text);
    return { value, outOfRange: undefined };
  }
  const found = new WeakMap<object, string>();
  const digits = new WeakMap<object, Map<string, string>>();
  let rootPath: string | undefined;
  const value: unknown = JSON.parse(
    text,
    function revive(
      this: object,
      key: string,
      child: unknown,
      context?: { readonly source?: string },
    ) {
      const source = context?.source;
      if (
        source !== undefined &&
        INTEGER.test(source) &&
        Number.isFinite(child) &&
        !Number.isSafeInteger(child)
      ) {
        if (exactIds.has(key) || key === "$group_key") {
          return source;
        }
        digits.set(
          this,
          (digits.get(this) ?? new Map<string, string>()).set(key, source),
        );
      }
      if (key === "properties" && typeof child === "object" && child !== null) {
        const ids = exactIdKeys(this);
        const exact = [...(digits.get(child) ?? [])].filter(([name]) =>
          ids.includes(name),
        );
        Object.assign(child, Object.fromEntries(exact));
      }
      if (key === "$groups" && typeof child === "object" && child !== null) {
        Object.assign(child, Object.fromEntries(digits.get(child) ?? []));
      }
      let inner: string | undefined;
      if (typeof child === "number" && !Number.isFinite(child)) {
        inner = "";
      } else if (typeof child === "object" && child !== null) {
        inner = found.get(child);
      }
      if (inner !== undefined && !found.has(this)) {
        found.set(this, segment(this, key) + inner);
      }
      rootPath = inner;
      return child;
    },
  );
  return { value, outOfRange: rootPath };
};

const refused = (reason: JsonRefused["reason"], message: string) =>
  Result.fail(new JsonRefused({ reason, message }));

export const parseIntakeJson = (
  text: string,
  exactIds: ReadonlySet<string> = NO_KEYS,
) => {
  const shape = jsonShapeError(text);
  if (shape !== undefined) {
    return refused("shape", shape);
  }
  return Result.flatMap(
    Result.try({
      try: () => parseWithRange(text, exactIds),
      catch: (error) => {
        if (error instanceof SyntaxError) {
          return new JsonRefused({ reason: "syntax", message: error.message });
        }
        throw error;
      },
    }),
    ({ value, outOfRange }) =>
      outOfRange === undefined
        ? Result.succeed(value)
        : refused(
            "range",
            `number out of range at ${outOfRange === "" ? "(root)" : outOfRange.replace(/^\./u, "")}`,
          ),
  );
};

export const tooLarge = (reason: string) =>
  new PayloadTooLarge({ message: `maximum event size exceeded: ${reason}` });

const GZIP_MAGIC_FIRST = 0x1f;
const GZIP_MAGIC_SECOND = 0x8b;

const missingPayload = new BadRequest({
  message: "request missing data payload",
});

const isGzip = (bytes: Uint8Array): boolean =>
  bytes[0] === GZIP_MAGIC_FIRST && bytes[1] === GZIP_MAGIC_SECOND;

const gunzip = (
  bytes: Uint8Array,
  maxBytes: number,
): Effect.Effect<Uint8Array, IngestError> =>
  decompressWithin(
    bytes,
    "gzip",
    () =>
      new BadRequest({
        message: "failed to decode request: invalid GZIP data",
      }),
    {
      maxBytes,
      onTooLarge: (got) =>
        tooLarge(
          `Decompressed payload would exceed ${maxBytes} bytes (got ${got} bytes)`,
        ),
    },
  );

const lossyUtf8 = new TextDecoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

export const decodeUtf8 = (bytes: Uint8Array, decoder = strictUtf8) =>
  Effect.try({
    try: () => decoder.decode(bytes),
    catch: () =>
      new BadRequest({
        message: "failed to decode request: invalid UTF8 in request payload",
      }),
  });

const fromBase64 = (text: string): Effect.Effect<Uint8Array, BadRequest> =>
  Effect.fromResult(decodeForgivingBase64(text.trim())).pipe(
    Effect.mapError(
      () =>
        new BadRequest({ message: "failed to decode request: invalid base64" }),
    ),
  );

const outOfBase64 = (bytes: Uint8Array): Uint8Array =>
  isGzip(bytes)
    ? bytes
    : Result.getOrElse(
        decodeForgivingBase64(lossyUtf8.decode(bytes)),
        () => bytes,
      );

const LZ_STRING: ReadonlySet<string> = new Set(["lz64", "lz-string"]);

const fromLzString = (
  text: string,
  maxBytes: number,
): Effect.Effect<string, IngestError> =>
  Effect.mapError(
    Effect.fromResult(
      inflateLzString(text.trim().replaceAll(" ", "+"), maxBytes),
    ),
    (cause) =>
      cause instanceof LzStringTooLarge
        ? tooLarge(`Decompressed LZ64 payload would exceed ${maxBytes} bytes`)
        : new BadRequest({
            message:
              "failed to decode request: decompress_lz64: failed decompress to UTF16",
          }),
  );

const parseJson = (text: string): Effect.Effect<unknown, BadRequest> =>
  Effect.mapError(
    Effect.fromResult(parseIntakeJson(text, DISTINCT_ID_KEYS)),
    ({ message }) =>
      new BadRequest({ message: `failed to parse request: ${message}` }),
  );

const looksLikeJson = (text: string): boolean => {
  const first = text.trimStart().charAt(0);
  return first === "{" || first === "[";
};

export const isBodyTooLarge = ({ reason }: HttpServerError.HttpServerError) =>
  reason instanceof HttpServerError.RequestParseError &&
  reason.reason === "BodyTooLarge";

export const readBytes = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<Uint8Array, IngestError> => {
  const readOnce = request.modify({});
  return readOnce.arrayBuffer.pipe(
    Effect.map((buffer) => new Uint8Array(buffer)),
    Effect.mapError((error) =>
      isBodyTooLarge(error)
        ? tooLarge(`Request body exceeds limit of ${maxBytes} bytes`)
        : missingPayload,
    ),
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(maxBytes),
    ),
  );
};

const queriedPayload = (data: string, compression: string): Uint8Array =>
  looksLikeJson(data) || LZ_STRING.has(compression)
    ? new TextEncoder().encode(data)
    : Result.getOrElse(decodeForgivingBase64(data), () =>
        new TextEncoder().encode(data),
      );

const decodeBytes = (
  request: HttpServerRequest.HttpServerRequest,
  limits: IntakeLimits,
  sent: Uint8Array,
  decoder: TextDecoder,
): Effect.Effect<unknown, IngestError> =>
  Effect.gen(function* decode() {
    const url = new URL(request.originalUrl);
    const compression = url.searchParams.get("compression") ?? "";
    const encoding = request.headers["content-encoding"] ?? "";
    let bytes = sent;
    if (bytes.byteLength === 0) {
      return yield* missingPayload;
    }
    if (
      compression.startsWith("gzip") ||
      encoding === "gzip" ||
      isGzip(bytes)
    ) {
      bytes = yield* gunzip(outOfBase64(bytes), limits.uncompressedBytes);
    }
    if (bytes.byteLength > limits.uncompressedBytes) {
      return yield* tooLarge(
        `Uncompressed payload size limit ${limits.uncompressedBytes} exceeded: ${bytes.byteLength}`,
      );
    }
    let text = yield* decodeUtf8(bytes, decoder);
    let hint = compression === "" ? encoding : compression;
    const contentType = request.headers["content-type"] ?? "";
    if (contentType.startsWith("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(text);
      const data = form.get("data");
      if (data === null) {
        return yield* new BadRequest({
          message:
            "failed to decode request: expected form data in POST request payload",
        });
      }
      text = looksLikeJson(data) ? data : data.trim().replaceAll(" ", "+");
      hint = compression === "" ? (form.get("compression") ?? hint) : hint;
    }
    if (text.trim() === "") {
      return yield* missingPayload;
    }
    if (LZ_STRING.has(hint) && !looksLikeJson(text)) {
      text = yield* fromLzString(text, limits.uncompressedBytes);
    }
    if (!looksLikeJson(text)) {
      const inner = yield* fromBase64(text);
      text = yield* decodeUtf8(
        isGzip(inner) ? yield* gunzip(inner, limits.uncompressedBytes) : inner,
        decoder,
      );
    }
    return yield* parseJson(text);
  });

export const decodeBody = (
  request: HttpServerRequest.HttpServerRequest,
  limits: IntakeLimits,
): Effect.Effect<unknown, IngestError> =>
  Effect.flatMap(readBytes(request, limits.bodyBytes), (body) =>
    decodeBytes(request, limits, body, lossyUtf8),
  );

export const decodeCapture = (
  request: HttpServerRequest.HttpServerRequest,
  limits: IntakeLimits,
): Effect.Effect<unknown, IngestError> =>
  Effect.flatMap(readBytes(request, limits.bodyBytes), (body) => {
    const { searchParams } = new URL(request.originalUrl);
    const data = searchParams.get("data") ?? "";
    return decodeBytes(
      request,
      limits,
      data === ""
        ? body
        : queriedPayload(data, searchParams.get("compression") ?? ""),
      strictUtf8,
    );
  });
