import { Effect, Schema } from "effect";
import { expect, test } from "effect-playwright/test";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { POSTGRES_GATE_URL } from "./endpoints.ts";
import {
  E2EProject,
  OPENHAWK_URL,
  api,
  capture,
  e2eProject,
} from "./openhawk.ts";

const uuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());

const ATTEMPTS = 5;

const acceptedSessions = HttpClient.execute(
  HttpClientRequest.get(`${POSTGRES_GATE_URL}/connections`),
).pipe(
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.flatMap((response) => response.text),
  Effect.flatMap(Schema.decodeUnknownEffect(Schema.NumberFromString)),
  Effect.orDie,
);

const sessionsOpenedBy = <Value, Failure, Services>(
  effect: Effect.Effect<Value, Failure, Services>,
) =>
  Effect.gen(function* () {
    const before = yield* acceptedSessions;
    yield* effect;
    return (yield* acceptedSessions) - before;
  });

const sessionsOpenedByEach = <Value, Failure, Services>(
  effect: Effect.Effect<Value, Failure, Services>,
) =>
  Effect.forEach(Array.from({ length: ATTEMPTS }), () =>
    sessionsOpenedBy(effect),
  );

const timesOver = (sessions: number) =>
  Array.from({ length: ATTEMPTS }, () => sessions);

test.describe(() => {
  test.layer(e2eProject("postgres sessions"))((it) => {
    it.effect(
      "an API request that reads the key, the project and its dashboards uses one Postgres session",
      () =>
        Effect.gen(function* run() {
          const listed = Effect.map(api("/dashboards/"), (response) => {
            expect(response.status).toBe(200);
          });
          expect(yield* sessionsOpenedByEach(listed)).toEqual(timesOver(1));
        }),
    );

    it.effect(
      "an API request refused before any query opens no Postgres session",
      () =>
        Effect.gen(function* run() {
          const project = yield* E2EProject;
          const refused = HttpClient.execute(
            HttpClientRequest.put(
              `${OPENHAWK_URL}/api/projects/${project.id}/error_tracking/symbol_sets/${yield* uuid}/upload`,
            ).pipe(
              HttpClientRequest.bodyUint8Array(
                new Uint8Array([1]),
                "application/octet-stream",
              ),
            ),
          ).pipe(
            Effect.flatMap((response) =>
              Effect.sync(() => {
                expect(response.status).toBe(403);
              }),
            ),
          );
          expect(yield* sessionsOpenedByEach(refused)).toEqual(timesOver(0));
        }),
    );

    it.effect(
      "a capture for a token the Worker has already seen opens no Postgres session",
      () =>
        Effect.gen(function* run() {
          const at = new Date().toISOString();
          yield* capture("warms the token cache", "sessions", at);
          expect(
            yield* sessionsOpenedByEach(
              capture("served from the token cache", "sessions", at),
            ),
          ).toEqual(timesOver(0));
        }),
    );
  });
});
