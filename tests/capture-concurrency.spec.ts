import { Effect, Schema } from "effect";
import { expect, test } from "effect-playwright/test";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  E2EProject,
  OPENHAWK_URL,
  e2eProject,
  lakeRows,
  literal,
  poll,
} from "./openhawk.ts";

const TOKEN_CACHE = "31 seconds";
const BURST = 10;

const uuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());

const StoredEvent = Schema.Struct({ event: Schema.String });

const storedEvents = (distinctId: string) =>
  Effect.flatMap(
    lakeRows(
      `select event from events where distinct_id = ${literal(distinctId)}`,
    ),
    Schema.decodeUnknownEffect(Schema.Array(StoredEvent)),
  );

const answered = (
  event: string,
  request: HttpClientRequest.HttpClientRequest,
) =>
  HttpClient.execute(request).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (text) => ({
        event,
        status: response.status,
        text,
      })),
    ),
    Effect.timeout("20 seconds"),
    Effect.catchTag("TimeoutError", () =>
      Effect.succeed({ event, status: 0, text: "no answer in 20 s" }),
    ),
  );

const burst = (token: string, distinctId: string, label: string) => {
  const names = [...Array.from({ length: BURST }).keys()].map(
    (index) => `${label} ${String(index)}`,
  );
  const captures = names.map((event) =>
    answered(
      event,
      HttpClientRequest.post(`${OPENHAWK_URL}/e/`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          api_key: token,
          event,
          distinct_id: distinctId,
          timestamp: new Date().toISOString(),
        }),
      ),
    ),
  );
  const sdkStarts = names.flatMap((event) => [
    answered(
      `${event} flags`,
      HttpClientRequest.post(`${OPENHAWK_URL}/flags/?v=2&config=true`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ token, distinct_id: distinctId }),
      ),
    ),
    answered(
      `${event} config`,
      HttpClientRequest.get(`${OPENHAWK_URL}/array/${token}/config`),
    ),
  ]);
  return Effect.map(
    Effect.all([...captures, ...sdkStarts], { concurrency: "unbounded" }),
    (answers) => ({
      names,
      failed: answers.filter((answer) => answer.status !== 200),
    }),
  );
};

test.describe(() => {
  test.describe.configure({ timeout: 180_000 });
  test.layer(e2eProject("concurrent first lookups"))((it) => {
    it.effect(
      "concurrent capture, flags and config on a cold token and after the token cache expires all answer 200, and each event lands once",
      () =>
        Effect.gen(function* run() {
          const project = yield* E2EProject;
          const visitor = `concurrent-${yield* uuid}`;

          const cold = yield* burst(project.token, visitor, "cold");
          expect(cold.failed).toEqual([]);

          yield* Effect.sleep(TOKEN_CACHE);

          const idle = yield* burst(project.token, visitor, "after idle");
          expect(idle.failed).toEqual([]);

          yield* poll(storedEvents(visitor), (stored) => {
            expect(stored.map((row) => row.event).toSorted()).toEqual(
              [...cold.names, ...idle.names].toSorted(),
            );
          });
        }),
    );
  });
});
