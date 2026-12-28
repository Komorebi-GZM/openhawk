import { Effect, Schema } from "effect";
import { expect, test } from "effect-playwright/test";

import {
  api,
  apiJson,
  capture,
  E2EProject,
  e2eProject,
  poll,
  waitForStream,
} from "./openhawk.ts";

const HOUR = 60 * 60 * 1000;
const PERSON = "bounds-person";
const OTHER = "bounds-other";
const EMAIL = "bounds@e2e.test";
const SENT = [
  { event: "opened_report", hoursAgo: 1 },
  { event: "shared_report", hoursAgo: 5 },
  { event: "closed_report", hoursAgo: 30 },
];

const Persons = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      distinct_ids: Schema.Array(Schema.String),
    }),
  ),
});
const Events = Schema.Struct({
  results: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
});

const seed = Effect.gen(function* seed() {
  const project = yield* E2EProject;
  const now = Date.now();
  for (const { event, hoursAgo } of SENT) {
    yield* capture(
      event,
      PERSON,
      new Date(now - hoursAgo * HOUR).toISOString(),
      {
        $set: { email: EMAIL },
      },
    );
  }
  yield* capture("opened_report", OTHER, new Date(now - HOUR).toISOString());
  yield* poll(apiJson("/persons/?limit=100", Persons), ({ results }) => {
    expect(results.flatMap(({ distinct_ids }) => distinct_ids)).toEqual(
      expect.arrayContaining([PERSON, OTHER]),
    );
  });
  yield* waitForStream(project.id);
  const persons = yield* apiJson("/persons/?limit=100", Persons);
  const person = persons.results.find(({ distinct_ids }) =>
    distinct_ids.includes(PERSON),
  );
  if (person === undefined) {
    return yield* Effect.die(new Error("the seeded person is missing"));
  }
  return person.id;
});

const personEvents = (personId: string, after: string, before: string) =>
  api("/query/", "POST", {
    query: {
      kind: "EventsQuery",
      select: ["event", "distinct_id"],
      personId,
      after,
      before,
      limit: 100,
    },
  });

const sentBetween = (fromHoursAgo: number, toHoursAgo: number) =>
  SENT.filter(
    ({ hoursAgo }) => hoursAgo < fromHoursAgo && hoursAgo > toHoursAgo,
  )
    .map(({ event }) => event)
    .toSorted();

const hoursAgo = (now: number, hours: number) =>
  new Date(now - hours * HOUR).toISOString();

test.describe(() => {
  test.layer(e2eProject("e2e-event-time-bounds"))((it) => {
    it.effect(
      "lists a person's events for bounds that reach past what the lake can store",
      () =>
        Effect.gen(function* run() {
          const personId = yield* seed;
          const now = Date.now();
          for (const [after, before, events] of [
            [
              "0001-01-01T00:00:00Z",
              "9999-12-31T23:59:59Z",
              sentBetween(Infinity, -Infinity),
            ],
            [
              "1600-01-01T00:00:00Z",
              "2300-01-01T00:00:00Z",
              sentBetween(Infinity, -Infinity),
            ],
            [
              "0001-01-01T00:00:00Z",
              hoursAgo(now, 3),
              sentBetween(Infinity, 3),
            ],
            [
              hoursAgo(now, 10),
              "9999-12-31T23:59:59Z",
              sentBetween(10, -Infinity),
            ],
            ["1500-01-01T00:00:00Z", "1600-01-01T00:00:00Z", []],
            ["2300-01-01T00:00:00Z", "2400-01-01T00:00:00Z", []],
            ["2300-01-01T00:00:00Z", hoursAgo(now, 0), []],
          ] as const) {
            const response = yield* personEvents(personId, after, before);
            expect(response.status).toBe(200);
            const { results } = yield* Schema.decodeUnknownEffect(Events)(
              response.body,
            );
            expect(results.map(([event]) => event).toSorted()).toEqual(events);
            expect(
              results.every(([, distinctId]) => distinctId === PERSON),
            ).toBe(true);
          }
        }),
    );
  });
});
