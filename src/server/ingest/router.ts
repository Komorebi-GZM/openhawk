import { Effect, Fiber, Option, Schema, SchemaTransformation } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { ArrivalTime, keptAlive } from "../http/request-services.ts";
import { answeredFailure } from "../http/server-errors.ts";
import { jsonBytes } from "../lib/bytes.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { warnDropped } from "../storage/dropped-events.ts";
import { checkCapture } from "./capture-check.ts";
import type { CaptureV1Error } from "./capture-v1-request.ts";
import {
  bodyTooLarge,
  decodeV1Body,
  errorBody,
  fail,
  readMeta,
} from "./capture-v1-request.ts";
import { parseV1Batch } from "./capture-v1.ts";
import { config, configScript } from "./config-routes.ts";
import { isCookieless } from "./cookieless.ts";
import { CAPTURE_METHODS, FLAGS_METHODS, preflight, withCors } from "./cors.ts";
import {
  decodeBody,
  decodeCapture,
  EVENT_LIMITS,
  EVENT_TOO_LARGE,
  MAX_BODY_BYTES,
  MAX_EVENT_BYTES,
  readBytes,
  REPLAY_LIMITS,
  tooLarge,
} from "./decode-body.ts";
import type { IngestEvent } from "./envelope.ts";
import { normalize, querySentAt } from "./envelope.ts";
import type { IngestError } from "./errors.ts";
import { PayloadTooLarge, Unauthorized } from "./errors.ts";
import { EventSink, PipelineError } from "./event-sink.ts";
import type { StorageError } from "./event-sink.ts";
import { originOf } from "./origin.ts";
import { projectSettings } from "./project-tokens.ts";
import {
  flagsGetResponse,
  decideResponse,
  flagsResponse,
} from "./remote-config.ts";
import { checkReplayRequest, recordingRequest } from "./replay-request.ts";
import {
  AI_V1_PATHS,
  CAPTURE_PATHS,
  CAPTURE_V1_PATHS,
  DECIDE_PATHS,
  FLAGS_PATHS,
} from "./sdk-paths.ts";

const PLAIN_TEXT = "text/plain;charset=UTF-8";

const statusOf = (error: IngestError): number => {
  if (error instanceof PayloadTooLarge) {
    return 413;
  }
  return error instanceof Unauthorized ? 401 : 400;
};

const errorResponse = (error: IngestError) =>
  HttpServerResponse.text(error.message, {
    status: statusOf(error),
    contentType: "text/plain; charset=utf-8",
  });

const unavailable = HttpServerResponse.text("Service Unavailable", {
  status: 503,
  headers: { "retry-after": "1" },
  contentType: PLAIN_TEXT,
});

const methodNotAllowed = HttpServerResponse.text("Method Not Allowed", {
  status: 405,
  contentType: PLAIN_TEXT,
});

const fromClient = (
  request: HttpServerRequest.HttpServerRequest,
  events: readonly IngestEvent[],
) =>
  Effect.sync((): readonly IngestEvent[] => {
    const origin = originOf(request);
    return origin === undefined
      ? events
      : events.map((event) => ({ ...event, origin }));
  });

const REPLAY_PATH = /^\/s\/*$/u;

const v1ErrorResponse = (error: CaptureV1Error) =>
  HttpServerResponse.jsonUnsafe(errorBody(error), { status: error.status });

const streamFailure = (error: StorageError, legacy = false) => {
  const cause = error.cause;
  if (!(cause instanceof PipelineError) || cause.status === 503) {
    return Effect.fail(error);
  }
  if (legacy && cause.status === 413) {
    return Effect.succeed(errorResponse(tooLarge(EVENT_TOO_LARGE)));
  }
  return Effect.succeed(
    v1ErrorResponse(
      fail(
        cause.status,
        cause.status === 413 ? "payload_too_large" : "invalid_request",
        "Invalid capture record",
      ),
    ),
  );
};

const answerWritten = <Success, Failure>(
  write: Effect.Effect<void, StorageError>,
  answer: (
    written: Effect.Effect<void, StorageError>,
  ) => Effect.Effect<Success, Failure>,
) =>
  Effect.flatMap(Effect.forkChild(write), (writing) =>
    answer(Fiber.join(writing)),
  );

const thenAnswer =
  <Failure>(
    answer: Effect.Effect<HttpServerResponse.HttpServerResponse, Failure>,
  ) =>
  (written: Effect.Effect<void, StorageError>) =>
    Effect.andThen(written, answer);

const UNCACHED = { "cache-control": "no-store" };

const CAPTURING_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST"]);

const capture = Effect.gen(function* captureRequest() {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!CAPTURING_METHODS.has(request.method)) {
    return Effect.succeed(methodNotAllowed);
  }
  const url = new URL(request.originalUrl);
  const replay = REPLAY_PATH.test(url.pathname);
  const checked = yield* checkCapture(
    yield* decodeCapture(request, replay ? REPLAY_LIMITS : EVENT_LIMITS),
    url.pathname,
  );
  const fitting = replay
    ? checked.events
    : checked.events.filter(
        ({ raw }) =>
          jsonBytes({ ...raw, sent_at: undefined }) <= MAX_EVENT_BYTES,
      );
  const events = yield* normalize(
    replay ? recordingRequest(checked) : { ...checked, events: fitting },
    yield* yield* ArrivalTime,
    querySentAt(url.searchParams),
  );
  const sink = yield* EventSink;
  if (replay) {
    yield* checkReplayRequest(checked);
  }
  const kept = events.filter((event) => !isCookieless(event));
  if (kept.length < events.length) {
    yield* Effect.logWarning("capture dropped cookieless events", {
      count: events.length - kept.length,
    });
  }
  yield* warnDropped(
    checked.events
      .filter((event) => !fitting.includes(event))
      .map(() => "event_too_large"),
  );
  const headers = request.method === "POST" ? {} : UNCACHED;
  return answerWritten(
    sink.write(yield* fromClient(request, kept), { replay }),
    thenAnswer(
      fitting.length < checked.events.length
        ? Effect.fail(tooLarge(EVENT_TOO_LARGE))
        : Effect.succeed(
            url.searchParams.get("beacon") === "1"
              ? HttpServerResponse.empty({ status: 204, headers })
              : HttpServerResponse.jsonUnsafe({ status: "Ok" }, { headers }),
          ),
    ),
  );
}).pipe(
  Effect.flatten,
  Effect.catchTags({
    StorageError: (error) => streamFailure(error, true),
    BadRequest: (error) => Effect.succeed(errorResponse(error)),
    PayloadTooLarge: (error) => Effect.succeed(errorResponse(error)),
    Unauthorized: (error) => Effect.succeed(errorResponse(error)),
  }),
);

const v1Unavailable = v1ErrorResponse(
  fail(503, "service_unavailable", "Service Unavailable"),
).pipe(HttpServerResponse.setHeader("retry-after", "1"));

const v1Results =
  (results: Effect.Success<ReturnType<typeof parseV1Batch>>["results"]) =>
  (written: Effect.Effect<void, StorageError>) =>
    written.pipe(
      Effect.as<readonly string[]>([]),
      Effect.catch((error) =>
        error.cause instanceof PipelineError && error.cause.oversized
          ? Effect.succeed(error.cause.oversized)
          : Effect.fail(error),
      ),
      Effect.map((oversized) =>
        HttpServerResponse.jsonUnsafe({
          results: {
            ...results,
            ...Object.fromEntries(
              oversized.map((uuid) => [
                uuid,
                { ...results[uuid], result: "drop", details: "event_too_big" },
              ]),
            ),
          },
        }),
      ),
    );

const captureV1 = Effect.fnUntraced(
  function* captureV1Request(aiOnly: boolean) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method !== "POST") {
      return Effect.succeed(methodNotAllowed);
    }
    const now = yield* yield* ArrivalTime;
    const meta = yield* readMeta({ headers: request.headers, now });
    const bytes = yield* readBytes(request, MAX_BODY_BYTES).pipe(
      Effect.catchTag("BadRequest", () => Effect.succeed(new Uint8Array())),
    );
    const payload = yield* decodeV1Body(
      bytes,
      request.headers["content-encoding"]?.trim().toLowerCase(),
    );
    const { events, results } = yield* parseV1Batch(payload, meta, now, aiOnly);
    const sink = yield* EventSink;
    return answerWritten(
      sink.write(yield* fromClient(request, events)),
      v1Results(results),
    );
  },
  Effect.flatten,
  Effect.catchTags({
    StorageError: (error) => streamFailure(error),
    CaptureV1Error: (error) => Effect.succeed(v1ErrorResponse(error)),
    PayloadTooLarge: () => Effect.succeed(v1ErrorResponse(bodyTooLarge)),
  }),
);

const loggingFailure = <Failure, Requirements>(
  answer: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    Failure,
    Requirements
  >,
  onFailure: HttpServerResponse.HttpServerResponse,
) =>
  answer.pipe(
    Effect.catchCause((cause) => Effect.as(answeredFailure(cause), onFailure)),
  );

const authenticationError = (code: string, detail: string) =>
  HttpServerResponse.jsonUnsafe(
    { type: "authentication_error", code, detail, attr: null },
    { status: 401 },
  );

const noFlagsToken = authenticationError(
  "not_authenticated",
  "No API token provided. Please include a valid API token in your request.",
);

const unknownFlagsToken = authenticationError(
  "authentication_failed",
  "The provided API key is invalid or has expired. Please check your API key and try again.",
);

const FlagsBody = Schema.Struct({
  distinct_id: Schema.optional(Schema.Unknown),
  token: Schema.optional(Schema.Unknown),
  $token: Schema.optional(Schema.Unknown),
  api_key: Schema.optional(Schema.Unknown),
});
const decodeFlagsBody = Schema.decodeUnknownOption(FlagsBody);

type FlagsBody = typeof FlagsBody.Type;

const hasDistinctId = (body: FlagsBody | undefined): boolean =>
  body?.distinct_id !== undefined && body.distinct_id !== null;

const flagsToken = (body: FlagsBody | undefined): string | undefined => {
  const token = body?.token ?? body?.$token ?? body?.api_key;
  return typeof token === "string" && token !== "" ? token : undefined;
};

const FlagsVersion = Schema.String.check(Schema.isPattern(/^\d{1,9}$/u)).pipe(
  Schema.decodeTo(Schema.Number, SchemaTransformation.numberFromString),
);

const flagsAt = (legacyDecide: boolean) =>
  Effect.gen(function* flagsRequest() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method === "GET" || request.method === "HEAD") {
      return HttpServerResponse.jsonUnsafe(yield* flagsGetResponse);
    }
    const body = Option.getOrUndefined(
      decodeFlagsBody(yield* decodeBody(request, EVENT_LIMITS)),
    );
    const token = flagsToken(body);
    if (token === undefined) {
      return noFlagsToken;
    }
    const settings = yield* projectSettings(token);
    if (Option.isNone(settings)) {
      return unknownFlagsToken;
    }
    if (!hasDistinctId(body)) {
      return HttpServerResponse.text(
        "The distinct_id field is missing from the request. Please include a valid identifier.",
        { status: 400, contentType: "text/plain; charset=utf-8" },
      );
    }
    const query = new URL(request.originalUrl).searchParams;
    const version = Option.getOrUndefined(
      Schema.decodeUnknownOption(FlagsVersion)(query.get("v")),
    );
    return HttpServerResponse.jsonUnsafe(
      legacyDecide
        ? yield* decideResponse({
            version,
            config: !query.has("config") || query.get("config") === "true",
            settings: settings.value,
            headers: request.headers,
          })
        : yield* flagsResponse({
            version,
            config: query.get("config") === "true",
            settings: settings.value,
            headers: request.headers,
          }),
    );
  }).pipe(
    Effect.catchTags({
      BadRequest: () =>
        Effect.succeed(
          HttpServerResponse.text(
            "Failed to decode request: invalid JSON. Please check your request format and try again.",
            { status: 400, contentType: "text/plain; charset=utf-8" },
          ),
        ),
      PayloadTooLarge: (error) => Effect.succeed(errorResponse(error)),
    }),
  );

const orUnavailable = <Failure, Requirements>(
  answer: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    Failure,
    Requirements
  >,
) =>
  answer.pipe(
    Effect.catchCause((cause) =>
      Effect.as(answeredFailure(cause), unavailable),
    ),
  );

const staticScript = Effect.succeed(
  HttpServerResponse.empty({
    status: 404,
    headers: { "cache-control": "no-store" },
  }),
);

const ingest = <Failure, Requirements>(
  answer: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    Failure,
    Requirements
  >,
  methods: string,
) =>
  Effect.gen(function* ingestRequest() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method === "OPTIONS") {
      return preflight(request, methods);
    }
    return withCors(request)(yield* answer);
  });

const ingestRoute = <Failure, Requirements>(
  path: HttpRouter.PathInput,
  answer: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    Failure,
    Requirements
  >,
  methods = CAPTURE_METHODS,
) =>
  HttpRouter.route("*", path, keptAlive(ingest(answer, methods)), {
    uninterruptible: true,
  });

const IngestRouteList = HttpRouter.addAll([
  ...CAPTURE_PATHS.map((path) =>
    ingestRoute(path, loggingFailure(capture, unavailable)),
  ),
  ...CAPTURE_V1_PATHS.map((path) =>
    ingestRoute(path, loggingFailure(captureV1(false), v1Unavailable)),
  ),
  ...AI_V1_PATHS.map((path) =>
    ingestRoute(path, loggingFailure(captureV1(true), v1Unavailable)),
  ),
  ...FLAGS_PATHS.map((path) =>
    ingestRoute(path, orUnavailable(flagsAt(false)), FLAGS_METHODS),
  ),
  ...DECIDE_PATHS.map((path) =>
    ingestRoute(path, orUnavailable(flagsAt(true)), FLAGS_METHODS),
  ),
  ingestRoute("/array/:token/config", orUnavailable(config)),
  ingestRoute("/array/:token/config.js", orUnavailable(configScript)),
  ingestRoute("/static/*", staticScript),
]);

export const IngestRoutes = IngestRouteList.pipe(
  HttpRouter.provideRequest(WebCryptoLayer),
);
