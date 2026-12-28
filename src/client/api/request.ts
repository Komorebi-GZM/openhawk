import { Context, Effect, Layer } from "effect";
import {
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";

import type { PageOf } from "@/client/lib/search-params";
import { OpenHawkApi } from "@/server/api/definition";
import { ApiError } from "@/server/api/errors";

export class Origin extends Context.Service<Origin, string>()(
  "openhawk/Origin",
) {}

const makeClient = Effect.flatMap(Origin, (baseUrl) =>
  HttpApiClient.make(OpenHawkApi, {
    baseUrl,
    transformClient: HttpClient.mapRequest(HttpClientRequest.acceptJson),
  }),
);

export class Api extends Context.Service<
  Api,
  Effect.Success<typeof makeClient>
>()("openhawk/Api") {}

export const apiLayer = Layer.effect(Api, makeClient);

export type Client = Api["Service"];

export type Respond = (request: Request) => Promise<Response>;

const answering = (respond: Respond) =>
  HttpClient.make((request, url, signal) =>
    Effect.map(
      Effect.tryPromise({
        try: async () =>
          respond(
            new Request(url, {
              method: request.method,
              headers: request.headers,
              signal,
              ...(request.body instanceof HttpBody.Uint8Array
                ? { body: new Uint8Array(request.body.body) }
                : {}),
            }),
          ),
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      }),
      (response) => HttpClientResponse.fromWeb(request, response),
    ),
  );

export const answeredBy = (
  origin: string,
  respond: Respond,
): Layer.Layer<Services> =>
  Layer.provideMerge(
    apiLayer,
    Layer.merge(
      Layer.succeed(HttpClient.HttpClient, answering(respond)),
      Layer.succeed(Origin, origin),
    ),
  );

export type Services = Api | HttpClient.HttpClient | Origin;

export const isApiError = (error: unknown): error is ApiError =>
  error instanceof ApiError;

export const statusOf = (error: unknown): number | undefined => {
  if (isApiError(error)) {
    return error.status;
  }
  return HttpClientError.isHttpClientError(error)
    ? error.response?.status
    : undefined;
};

export type LoadFailure =
  | { readonly kind: "missing"; readonly status: number }
  | { readonly kind: "unavailable"; readonly status: number }
  | {
      readonly kind: "slow";
      readonly status: number;
      readonly detail: string;
    }
  | { readonly kind: "unreachable" }
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly detail: string;
    }
  | { readonly kind: "broken"; readonly message: string };

const REFUSED = "OpenHawk refused this request.";
const BROKEN = "Something went wrong.";

const isUnreachable = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason instanceof HttpClientError.TransportError;

const TOO_WIDE: ReadonlySet<string> = new Set([
  "too_much_data",
  "read_unprocessable",
]);

export const needsShorterRange = (error: unknown): boolean =>
  isApiError(error) && TOO_WIDE.has(error.code);

const TIMED_OUT = "query_timeout";

export const isTimedOut = (error: unknown): boolean =>
  isApiError(error) && error.code === TIMED_OUT;

const EXPLAINED: ReadonlySet<string> = new Set([
  TIMED_OUT,
  "read_unprocessable",
]);

export const loadFailure = (error: unknown): LoadFailure => {
  const status = statusOf(error);
  if (isApiError(error) && EXPLAINED.has(error.code)) {
    return { kind: "slow", status: error.status, detail: error.detail };
  }
  if (status !== undefined && status >= 500) {
    return { kind: "unavailable", status };
  }
  if (status === 404) {
    return { kind: "missing", status };
  }
  if (status !== undefined && status >= 400) {
    return {
      kind: "refused",
      status,
      detail: isApiError(error) ? error.detail : REFUSED,
    };
  }
  if (isUnreachable(error)) {
    return { kind: "unreachable" };
  }
  return {
    kind: "broken",
    message:
      error instanceof Error && error.message !== "" ? error.message : BROKEN,
  };
};

const TEXT: Readonly<
  Record<Exclude<LoadFailure["kind"], "refused" | "slow" | "broken">, string>
> = {
  missing: "This item doesn't exist. Check the link.",
  unavailable: "OpenHawk couldn't reach its database. Try again in a moment.",
  unreachable:
    "OpenHawk couldn't be reached. Check your connection and try again.",
};

export const failureText = (failure: LoadFailure): string => {
  if (failure.kind === "refused" || failure.kind === "slow") {
    return failure.detail;
  }
  return failure.kind === "broken" ? failure.message : TEXT[failure.kind];
};

export const canRetry = (failure: LoadFailure): boolean =>
  failure.kind !== "missing" && failure.kind !== "refused";

export const statusTitle = (failure: LoadFailure): string | undefined =>
  "status" in failure ? `HTTP status ${failure.status}` : undefined;

export const errorMessage = (error: unknown): string => {
  if (isApiError(error) && error.status < 500) {
    return error.detail;
  }
  return failureText(loadFailure(error));
};

export const pageFrom = <Row>(page: {
  readonly next: string | null;
  readonly results: readonly Row[];
}): PageOf<Row> => ({ rows: page.results, next: page.next });
