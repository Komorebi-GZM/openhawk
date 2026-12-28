import { Context, Data, Effect } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
} from "effect/http";

export class Unreachable extends Data.TaggedError("Unreachable")<{
  readonly reason: string;
}> {}

interface Asked {
  readonly url: string;
  readonly init: RequestInit;
}

export interface Upstream {
  readonly client: HttpClient.HttpClient;
  readonly asked: readonly Asked[];
}

export type Respond = (url: string) => Effect.Effect<Response, unknown>;

export const upstream = (respond: Respond): Upstream => {
  const asked: Asked[] = [];
  const client = HttpClient.make((request, url, _signal, fiber) =>
    Effect.suspend(() => {
      asked.push({
        url: url.href,
        init:
          Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit) ??
          {},
      });
      return respond(url.href);
    }).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      Effect.mapError(
        (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      ),
    ),
  );
  return { client, asked };
};
