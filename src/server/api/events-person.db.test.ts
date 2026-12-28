import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { onEachDatabase } from "../testing/databases.ts";
import { during, EVENTS, seedIssue, send } from "../testing/visibility.ts";

const People = Schema.Struct({
  results: Schema.NonEmptyArray(Schema.Struct({ id: Schema.String })),
});
const Events = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({ event: Schema.String, distinct_id: Schema.String }),
  ),
});
const Rows = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.String)),
});
const Person = Schema.Struct({ id: Schema.Finite });

const listedFor = (id: string) =>
  during(send(`${EVENTS}&person_id=${id}`), () => Effect.void);

const queriedFor = (personId: string) =>
  during(
    send("/query/", {
      method: "POST",
      body: {
        query: {
          kind: "EventsQuery",
          select: ["event", "distinct_id"],
          after: "all",
          personId,
        },
      },
    }),
    () => Effect.void,
  );

onEachDatabase("The events of one person", (it) => {
  it.effect("are listed for the id the people list returns", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const listed = yield* send("/persons/?distinct_id=user-2");
      const { results } = yield* Schema.decodeUnknownEffect(People)(
        listed.body,
      );
      const { answer } = yield* during(
        send(`${EVENTS}&person_id=${results[0].id}`),
        () => Effect.void,
      );
      expect(answer.status).toBe(200);
      const events = yield* Schema.decodeUnknownEffect(Events)(answer.body);
      expect(
        events.results
          .map((row) => `${row.event} by ${row.distinct_id}`)
          .toSorted(),
      ).toEqual(["$exception by user-2", "$pageview by user-2"]);
      const unknown = yield* during(
        send(`${EVENTS}&person_id=00000000-0000-4000-8000-000000000001`),
        () => Effect.void,
      );
      expect(unknown.answer).toMatchObject({
        status: 200,
        body: { results: [] },
      });
    }),
  );

  it.effect("are listed for the number the person's page returns", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      const listed = yield* send("/persons/?distinct_id=user-2");
      const { results } = yield* Schema.decodeUnknownEffect(People)(
        listed.body,
      );
      const person = yield* send(`/persons/${results[0].id}/`);
      const { id } = yield* Schema.decodeUnknownEffect(Person)(person.body);
      const rest = (yield* listedFor(String(id))).answer;
      expect(rest.status).toBe(200);
      const events = yield* Schema.decodeUnknownEffect(Events)(rest.body);
      expect(events.results.map((row) => row.distinct_id)).toEqual([
        "user-2",
        "user-2",
      ]);
      const query = (yield* queriedFor(String(id))).answer;
      expect(query.status).toBe(200);
      const rows = yield* Schema.decodeUnknownEffect(Rows)(query.body);
      expect(rows.results.map((row) => row.join(" by ")).toSorted()).toEqual([
        "$exception by user-2",
        "$pageview by user-2",
      ]);
    }),
  );

  it.effect("accept every number that JavaScript holds exactly", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      for (const asked of [listedFor, queriedFor]) {
        expect((yield* asked("9007199254740991")).answer).toMatchObject({
          status: 200,
          body: { results: [] },
        });
        for (const tooLarge of ["9007199254740992", "9007199254740993"]) {
          expect((yield* asked(tooLarge)).answer.status).toBe(400);
        }
      }
    }),
  );
});
