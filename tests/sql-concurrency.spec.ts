import { Effect, Fiber, Schema } from "effect";
import { expect, test } from "effect-playwright/test";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { LAKE_GATE_URL } from "./endpoints.ts";
import {
  E2EProject,
  OPENHAWK_URL,
  capture,
  e2eProject,
  lakeRows,
  literal,
  poll,
} from "./openhawk.ts";

const VISITS = 3;

const uuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());

const gate = (action: "hold" | "release" | "fail") =>
  HttpClient.execute(
    HttpClientRequest.post(`${LAKE_GATE_URL}/gate/${action}`),
  ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.orDie);

const held = HttpClient.execute(
  HttpClientRequest.get(`${LAKE_GATE_URL}/gate/held`),
).pipe(
  Effect.flatMap((response) => response.text),
  Effect.orDie,
);

const holdOne = Effect.acquireRelease(gate("hold"), () => gate("release"));

const Counted = Schema.Struct({
  results: Schema.Array(Schema.Tuple([Schema.Finite])),
});

const ask = (query: string) =>
  Effect.gen(function* () {
    const project = yield* E2EProject;
    const response = yield* HttpClient.execute(
      HttpClientRequest.post(
        `${OPENHAWK_URL}/api/projects/${project.id}/query`,
      ).pipe(
        HttpClientRequest.bearerToken(project.apiKey),
        HttpClientRequest.bodyJsonUnsafe({
          query: { kind: "HogQLQuery", query },
        }),
      ),
    );
    const text = yield* response.text;
    return response.status === 200
      ? {
          status: response.status,
          results: (yield* Schema.decodeEffect(Schema.fromJsonString(Counted))(
            text,
          )).results,
        }
      : { status: response.status, text };
  }).pipe(
    Effect.timeout("70 seconds"),
    Effect.catchTag("TimeoutError", () =>
      Effect.succeed({ status: 0, text: "no answer in 70 s" }),
    ),
  );

const visitorQuery = (visitor: string, column: string) =>
  `select count() as ${column} from events where distinct_id = ${literal(visitor)}`;

const seeded = Effect.gen(function* () {
  const visitor = `sql-concurrency-${yield* uuid}`;
  const now = new Date().toISOString();
  for (let visit = 0; visit < VISITS; visit += 1) {
    yield* capture(`visit ${String(visit)}`, visitor, now);
  }
  yield* poll(
    lakeRows(
      `select event from events where distinct_id = ${literal(visitor)}`,
    ),
    (stored) => {
      expect(stored).toHaveLength(VISITS);
    },
  );
  return visitor;
});

const beside = (
  query: string,
  end: Effect.Effect<unknown, never, HttpClient.HttpClient>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* holdOne;
      const first = yield* Effect.forkChild(ask(query));
      yield* poll(held, (count) => {
        expect(count).toBe("1");
      });
      const second = yield* Effect.forkChild(ask(query));
      const answeredWhileHeld = yield* Effect.raceAll([
        Effect.as(Fiber.await(second), true),
        Effect.as(Fiber.await(first), false),
        Effect.as(Effect.sleep("5 seconds"), false),
      ]);
      yield* end;
      return {
        first: yield* Fiber.join(first),
        second: yield* Fiber.join(second),
        answeredWhileHeld,
      };
    }),
  );

const counted = { status: 200, results: [[VISITS]] };

test.describe(() => {
  test.describe.configure({ timeout: 120_000 });
  test.layer(e2eProject("sql concurrency"))((it) => {
    it.effect(
      "a SQL query asked while an identical one waits on the lake answers from its own read when the first finishes, and the next is served the same rows",
      () =>
        Effect.gen(function* run() {
          const visitor = yield* seeded;
          const query = visitorQuery(visitor, "finished");
          const answers = yield* beside(query, gate("release"));
          expect(answers.second).toEqual(counted);
          expect(answers.answeredWhileHeld).toBe(true);
          expect(answers.first).toEqual(counted);
          expect(yield* ask(query)).toEqual(counted);
        }),
    );

    it.effect(
      "a SQL query asked while an identical one waits on the lake answers from its own read when the first fails",
      () =>
        Effect.gen(function* run() {
          const visitor = yield* seeded;
          const answers = yield* beside(
            visitorQuery(visitor, "failed"),
            gate("fail"),
          );
          expect(answers.second).toEqual(counted);
          expect(answers.answeredWhileHeld).toBe(true);
          expect(answers.first.status).toBe(503);
        }),
    );

    it.effect(
      "a SQL query asked while an identical one waits on the lake answers from its own read when the first runs out of time",
      () =>
        Effect.gen(function* run() {
          const visitor = yield* seeded;
          const answers = yield* beside(
            visitorQuery(visitor, "timed_out"),
            Effect.void,
          );
          expect(answers.second).toEqual(counted);
          expect(answers.answeredWhileHeld).toBe(true);
          expect(answers.first.status).toBe(504);
        }),
    );
  });
});
