import { expect, layer } from "@effect/vitest";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { serve, testApp } from "../testing/app.ts";
import type { Answer } from "../testing/token-isolate.ts";
import {
  digestOf,
  down,
  isolate,
  projectRow,
  throughFailover,
} from "../testing/token-isolate.ts";
import { TOKEN_CACHE_LIMITS } from "./token-authority.ts";

const TOKEN = "phc_visitors";
const VISITOR = "203.0.113.7";
const SENT_BY_CLIENT = "198.51.100.1";
const slow: Answer = () => Effect.never;

const visited = (worker: ReturnType<typeof isolate>, properties: object = {}) =>
  Effect.map(
    serve(
      Object.assign(
        new Request("https://openhawk.test/e/", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": VISITOR,
          },
          body: JSON.stringify({
            event: "visited",
            properties: { token: TOKEN, distinct_id: "visitor", ...properties },
          }),
        }),
        { cf: { country: "GB", city: "London" } },
      ),
      worker.resources,
    ),
    ({ status }) => status,
  );

const lastStored = (worker: ReturnType<typeof isolate>) =>
  JSON.stringify(worker.sent.at(-1));

const LOCATED = [
  String.raw`\"$geoip_country_code\":\"GB\"`,
  String.raw`\"$geoip_city_name\":\"London\"`,
];

layer(testApp)("visitor IPs while the database can't be asked", (it) => {
  it.effect.each([
    ["is unreachable", down],
    ["is too slow to answer", slow],
  ] as const)(
    "after anonymization is turned on, an instance that remembers it as off stores no IP while the database %s, and still accepts and locates the events",
    ([, failing]) =>
      Effect.gen(function* () {
        const project = {
          ...projectRow(yield* digestOf(TOKEN), 7),
          anonymizeIps: false,
        };
        const database: Answer = () => Effect.succeed([{ ...project }]);
        const worker = isolate(TOKEN_CACHE_LIMITS, database);
        expect(yield* visited(worker)).toBe(200);
        expect(lastStored(worker)).toContain(VISITOR);

        project.anonymizeIps = true;
        worker.postgres.answer = failing;
        yield* TestClock.adjust(Duration.seconds(30));
        for (const properties of [{}, { $ip: SENT_BY_CLIENT }]) {
          const during = yield* Effect.forkChild(visited(worker, properties));
          yield* throughFailover;
          expect(yield* Fiber.join(during)).toBe(200);
        }
        expect(worker.sent).toHaveLength(3);
        const stored = worker.sent.slice(1).map((row) => JSON.stringify(row));
        expect(stored.join("\n")).not.toContain(VISITOR);
        expect(stored.join("\n")).not.toContain(SENT_BY_CLIENT);
        for (const located of LOCATED) {
          expect(stored[0]).toContain(located);
        }

        worker.postgres.answer = database;
        expect(yield* visited(worker)).toBe(200);
        expect(lastStored(worker)).not.toContain(VISITOR);
      }),
  );

  it.effect(
    "a project that keeps IPs gets them again as soon as the database answers",
    () =>
      Effect.gen(function* () {
        const project = projectRow(yield* digestOf(TOKEN), 7);
        const database: Answer = () => Effect.succeed([project]);
        const worker = isolate(TOKEN_CACHE_LIMITS, database);
        expect(yield* visited(worker)).toBe(200);
        worker.postgres.answer = down;
        yield* TestClock.adjust(Duration.seconds(30));
        const during = yield* Effect.forkChild(visited(worker));
        yield* throughFailover;
        expect(yield* Fiber.join(during)).toBe(200);

        worker.postgres.answer = database;
        expect(yield* visited(worker, { $ip: SENT_BY_CLIENT })).toBe(200);
        expect(yield* visited(worker)).toBe(200);
        expect(
          worker.sent.map((row) => {
            const text = JSON.stringify(row);
            return [text.includes(VISITOR), text.includes(SENT_BY_CLIENT)];
          }),
        ).toEqual([
          [true, false],
          [false, false],
          [false, true],
          [true, false],
        ]);
      }),
  );
});
