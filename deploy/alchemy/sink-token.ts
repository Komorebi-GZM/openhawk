import type { Redacted } from "effect";
import { Effect, Schedule } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

const CONSECUTIVE_ANSWERS = 3;

const NEW_TOKEN_WAIT = Schedule.max([
  Schedule.spaced("2 seconds"),
  Schedule.recurs(60),
]);

export const waitForSinkToken = Effect.fn("waitForSinkToken")(
  function* waitForSinkToken(lake: {
    readonly bucketName: string;
    readonly catalogUri: string;
    readonly warehouse: string;
    readonly token: Redacted.Redacted;
  }) {
    const readCatalog = HttpClient.execute(
      HttpClientRequest.get(`${lake.catalogUri}/v1/config`, {
        urlParams: { warehouse: lake.warehouse },
      }).pipe(HttpClientRequest.bearerToken(lake.token)),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    yield* Effect.repeat(readCatalog, {
      times: CONSECUTIVE_ANSWERS - 1,
      schedule: Schedule.spaced("1 second"),
    }).pipe(Effect.retry(NEW_TOKEN_WAIT));
    return { bucketName: lake.bucketName };
  },
  Effect.provide(FetchHttpClient.layer),
);
