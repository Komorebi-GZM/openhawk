import { Data, Effect, Option, Schema } from "effect";

import { decompressWithin } from "../lib/compression.ts";
import { matches } from "../lib/ids.ts";
import { inflateZstd, ZstdTooLarge } from "../lib/zstd.ts";
import {
  decodeUtf8,
  MAX_V1_DECOMPRESSED_BYTES,
  parseIntakeJson,
} from "./decode-body.ts";
import { isEventUuid } from "./envelope.ts";
import { repeatedField } from "./repeated-field.ts";
import { tokenProblem } from "./token-rule.ts";

const MAX_SDK_INFO_LENGTH = 200;

const REQUIRED_HEADERS = [
  "PostHog-Sdk-Info",
  "PostHog-Attempt",
  "PostHog-Request-Id",
  "PostHog-Request-Timestamp",
  "content-type",
  "user-agent",
] as const;

const isCalendarDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).getUTCDate() === Number(day.slice(-2));
export const isRfc3339 = matches(
  Schema.String.check(
    Schema.isPattern(
      /^\d{4}-\d{2}-\d{2}[Tt ](?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/u,
    ),
    Schema.makeFilter((text) => isCalendarDay(text.slice(0, 10))),
  ),
);
const MAX_ATTEMPT = 2 ** 32 - 1;
const isAttempt = (text: string) =>
  /^\+?\d+$/u.test(text) && Number(text) >= 1 && Number(text) <= MAX_ATTEMPT;
const isVisibleAscii = matches(
  Schema.String.check(Schema.isPattern(/^[!-~]+$/u)),
);

export class CaptureV1Error extends Data.TaggedError("CaptureV1Error")<{
  readonly status: number;
  readonly error: string;
  readonly description: string;
}> {}

export const fail = (status: number, error: string, description: string) =>
  new CaptureV1Error({ status, error, description });

export const errorBody = (error: CaptureV1Error) => ({
  error: error.error,
  error_description: error.description,
  error_uri: "https://posthog.com/docs/api",
});

interface CaptureV1Request {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly now: Date;
}

const header = (
  request: CaptureV1Request,
  name: string,
): string | undefined => {
  const value = request.headers[name.toLowerCase()];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
};

const projectToken = Effect.fnUntraced(function* projectToken(
  request: CaptureV1Request,
) {
  const authorization = header(request, "authorization");
  if (authorization === undefined) {
    return yield* fail(
      401,
      "missing_authorization",
      "missing Authorization header",
    );
  }
  const [scheme = "", token = "", ...rest] = authorization.split(/\s+/u);
  if (scheme.toLowerCase() !== "bearer" || token === "" || rest.length > 0) {
    return yield* fail(
      400,
      "invalid_header_value",
      "invalid header value: Authorization must be Bearer <token>",
    );
  }
  if (tokenProblem(token) !== undefined || !isVisibleAscii(token)) {
    return yield* fail(
      401,
      "invalid_api_token",
      "The provided API token is not valid.",
    );
  }
  return token;
});

export interface RequestMeta {
  readonly token: string;
  readonly clockSkewMs: number;
  readonly sdk: Option.Option<readonly [string, string]>;
}

const sdkLibrary = (
  value: string,
): Option.Option<readonly [string, string]> => {
  if (value.length > MAX_SDK_INFO_LENGTH) {
    return Option.none();
  }
  const slash = value.lastIndexOf("/");
  const lib = value.slice(0, slash).trim();
  const version = value.slice(slash + 1).trim();
  return slash === -1 || lib === "" || version === ""
    ? Option.none()
    : Option.some([lib, version] as const);
};

const SUPPORTED_ENCODINGS = new Set(["gzip", "deflate", "zstd"]);

export const readMeta = Effect.fnUntraced(function* readMeta(
  request: CaptureV1Request,
) {
  const token = yield* projectToken(request);
  const missing = REQUIRED_HEADERS.filter(
    (name) => header(request, name) === undefined,
  );
  if (missing.length > 0) {
    return yield* fail(
      400,
      "missing_required_headers",
      `request is missing required headers: [${missing.map((name) => JSON.stringify(name)).join(", ")}]`,
    );
  }
  const contentType = header(request, "content-type") ?? "";
  if (contentType.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return yield* fail(
      415,
      "unsupported_content_type",
      `unsupported content type: ${contentType}`,
    );
  }
  const encoding = header(request, "content-encoding")?.toLowerCase();
  if (encoding !== undefined && !SUPPORTED_ENCODINGS.has(encoding)) {
    return yield* fail(
      415,
      "unsupported_encoding",
      `unsupported content encoding: ${encoding}`,
    );
  }
  if (!isAttempt(header(request, "PostHog-Attempt") ?? "")) {
    return yield* fail(
      400,
      "invalid_header_value",
      "invalid header value: PostHog-Attempt",
    );
  }
  if (!isEventUuid(header(request, "PostHog-Request-Id") ?? "")) {
    return yield* fail(
      400,
      "invalid_header_value",
      "invalid header value: PostHog-Request-Id",
    );
  }
  const stamped = header(request, "PostHog-Request-Timestamp") ?? "";
  const sentAt = Date.parse(stamped);
  if (!isRfc3339(stamped) || Number.isNaN(sentAt)) {
    return yield* fail(
      400,
      "invalid_header_value",
      "invalid header value: PostHog-Request-Timestamp",
    );
  }
  return {
    token,
    clockSkewMs: sentAt - request.now.getTime(),
    sdk: sdkLibrary(header(request, "PostHog-Sdk-Info") ?? ""),
  } satisfies RequestMeta;
});

const decodeError = fail(
  400,
  "request_decoding_error",
  "Failed to decode request body.",
);
export const bodyTooLarge = fail(
  413,
  "payload_too_large",
  "payload too large: request body",
);

const invalidJson = fail(
  400,
  "request_parsing_error",
  "Failed to parse request body: invalid JSON.",
);

const inflate = (bytes: Uint8Array, format: "gzip" | "deflate") =>
  decompressWithin(bytes, format, () => decodeError, {
    maxBytes: MAX_V1_DECOMPRESSED_BYTES,
    onTooLarge: () => bodyTooLarge,
  });

const unzstd = (bytes: Uint8Array) =>
  Effect.mapError(
    Effect.fromResult(inflateZstd(bytes, MAX_V1_DECOMPRESSED_BYTES)),
    (cause) => (cause instanceof ZstdTooLarge ? bodyTooLarge : decodeError),
  );

export const decodeV1Body = Effect.fnUntraced(function* decodeV1Body(
  bytes: Uint8Array,
  encoding: string | undefined,
) {
  if (bytes.byteLength === 0) {
    return yield* fail(400, "empty_body", "request body is empty");
  }
  let raw = bytes;
  if (encoding === "gzip" || encoding === "deflate") {
    raw = yield* inflate(bytes, encoding);
  } else if (encoding === "zstd") {
    raw = yield* unzstd(bytes);
  }
  if (raw.byteLength > MAX_V1_DECOMPRESSED_BYTES) {
    return yield* bodyTooLarge;
  }
  const text = yield* Effect.mapError(decodeUtf8(raw), () => invalidJson);
  const payload = yield* Effect.mapError(
    Effect.fromResult(parseIntakeJson(text)),
    ({ reason, message }) =>
      reason === "syntax"
        ? invalidJson
        : fail(
            400,
            "request_parsing_error",
            `Failed to parse request body: ${message}.`,
          ),
  );
  const repeated = repeatedField(text);
  if (repeated !== undefined) {
    return yield* fail(
      400,
      "request_parsing_error",
      `Failed to parse request body: duplicate field \`${repeated}\`.`,
    );
  }
  return payload;
});
