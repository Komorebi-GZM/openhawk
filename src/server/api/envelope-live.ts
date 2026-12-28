import { Cause, Context, Effect, Layer, Option } from "effect";
import { Digest } from "effect/crypto";
import {
  HttpMiddleware,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { isTransientConnection, refusalOf } from "../../db/outage.ts";
import { CurrentUser, Database } from "../http/request-services.ts";
import { answeredFailure } from "../http/server-errors.ts";
import { ApiEnvelope, Interruptible } from "./envelope.ts";
import { ApiError, errorResponse } from "./errors.ts";
import { Members } from "./members.ts";

const serverError = HttpServerResponse.jsonUnsafe(
  {
    type: "server_error",
    code: "error",
    detail: "A server error occurred.",
    attr: null,
  },
  { status: 500 },
);

const busy = errorResponse(
  new ApiError({
    status: 503,
    type: "server_error",
    code: "service_unavailable",
    detail: "The database is busy. Try again in a moment.",
    retryAfterSeconds: 1,
  }),
);

const failed = (error: unknown, isRead: boolean) =>
  isRead && (isTransientConnection(error) || refusalOf(error) !== null)
    ? busy
    : serverError;

const isApiError = (error: unknown): error is ApiError =>
  error instanceof ApiError;

const answered = (
  error: ApiError,
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  Effect.as(answeredFailure(Cause.fail(error)), errorResponse(error));

export const apiFailures = <Success, Failure, Requirements>(
  effect: Effect.Effect<Success, Failure, Requirements>,
) =>
  Effect.catch(effect, (error) =>
    isApiError(error) ? Effect.fail(error) : Effect.die(error),
  );

const requested = <Identifier, Service>(
  key: Context.Key<Identifier, Service>,
) =>
  Effect.flatMap(
    Effect.serviceOption(key),
    Option.match({
      onNone: () => Effect.die(new Error(`${key.key} is not provided`)),
      onSome: Effect.succeed,
    }),
  );

const requestServices = Effect.gen(function* requestServices() {
  const database = yield* Effect.fromResult(yield* requested(Database));
  return Context.make(CurrentUser, yield* requested(CurrentUser)).pipe(
    Context.add(Members, yield* requested(Members)),
    Context.add(Digest.Digest, yield* requested(Digest.Digest)),
    Context.merge(yield* Layer.build(database)),
  );
});

const inRequest = <Success, Failure, Requirements>(
  answer: Effect.Effect<Success, Failure, Requirements>,
) =>
  Effect.scoped(
    Effect.flatMap(requestServices, (services) =>
      Effect.provideContext(answer, services),
    ),
  );

export const enveloped =
  (annotations: Context.Context<never>) =>
  <Failure, Requirements>(
    answer: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      Failure,
      Requirements
    >,
  ) =>
    Effect.gen(function* apiEnvelope() {
      const { method } = yield* HttpServerRequest.HttpServerRequest;
      const isRead =
        method === "GET" ||
        Option.isSome(Context.getOption(annotations, Interruptible));
      const run = inRequest(answer).pipe(
        Effect.catch((error) =>
          isApiError(error) ? answered(error) : Effect.fail(error),
        ),
      );
      return yield* (isRead ? Effect.interruptible(run) : run).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.orDie(Effect.failCause(cause))
            : Effect.as(
                answeredFailure(cause),
                failed(Cause.squash(cause), isRead),
              ),
        ),
      );
    }).pipe(
      Effect.map(
        HttpServerResponse.setHeader("cache-control", "private, no-store"),
      ),
    );

export const ApiEnvelopeLive = Layer.succeed(
  ApiEnvelope,
  (answer, { endpoint }) =>
    enveloped(endpoint.annotations)(HttpMiddleware.searchParamsParser(answer)),
);
