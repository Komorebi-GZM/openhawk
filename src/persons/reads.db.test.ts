import { expect, layer } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";

import {
  MeasuredD1,
  rowsReadBy,
  seedCrowd,
  slowed,
  totalOf,
} from "../server/testing/d1-reads.ts";
import { personId, seedPerson } from "../server/testing/persons.ts";
import { addProject } from "../server/testing/projects.ts";
import { Persons } from "./persons.ts";
import type { PersonPage } from "./persons.ts";

const PEOPLE = 16_000;
const EVERYONE: PersonPage = {
  distinctId: undefined,
  email: undefined,
  search: undefined,
  properties: [],
  limit: 100,
  offset: 0,
};
const ids = [personId(PEOPLE + 1)];

const found = (page: Partial<PersonPage>) =>
  Effect.gen(function* () {
    const persons = yield* Persons;
    const { value, read } = yield* rowsReadBy(
      persons.page(1, { ...EVERYONE, ...page }),
    );
    return { pks: value.map(({ pk }) => pk), read: totalOf(read) };
  });

layer(MeasuredD1, { excludeTestServices: true, timeout: 60_000 })(
  "a D1 project with many people",
  (project) => {
    project.layer(
      Layer.effectDiscard(
        Effect.gen(function* () {
          yield* addProject("phc_a");
          yield* seedCrowd(PEOPLE);
          yield* seedPerson(PEOPLE + 1, {
            properties: { email: "ann@shop.test" },
            ids: ["ann", "ann@shop.test"],
          });
        }),
      ),
    )((it) => {
      it.effect("finds one person by an exact ID without reading others", () =>
        Effect.gen(function* () {
          const persons = yield* Persons;
          const asked = [
            found({ search: { kind: "ids", ids } }),
            found({ distinctId: "ann" }),
            found({ distinctId: "ann", email: "ann@shop.test" }),
            Effect.map(
              rowsReadBy(persons.byDistinctIds(1, ["ann"])),
              ({ value, read }) => ({
                pks: value.map(({ pk }) => pk),
                read: totalOf(read),
              }),
            ),
          ];
          for (const { pks, read } of yield* Effect.all(asked)) {
            expect(pks).toEqual([PEOPLE + 1]);
            expect(read).toBeGreaterThan(0);
            expect(read).toBeLessThan(100);
          }
        }),
      );

      it.effect("lets other reads through while it looks for nobody", () =>
        Effect.gen(function* () {
          const persons = yield* Persons;
          const search = yield* Effect.forkChild(
            slowed(
              persons.page(1, {
                ...EVERYONE,
                search: { kind: "partial", term: "nobody" },
              }),
              300,
            ),
          );
          let answered = 0;
          while (search.pollUnsafe() === undefined) {
            yield* persons.get(1, personId(1));
            answered += 1;
          }
          expect(yield* Fiber.join(search)).toEqual([]);
          expect(answered).toBeGreaterThan(3);
        }),
      );

      it.effect("never reads everyone in one statement", () =>
        Effect.gen(function* () {
          const persons = yield* Persons;
          const term = "nobody";
          const plan = [{ key: "plan", value: "pro" }];
          const asked = [
            persons.page(1, { ...EVERYONE, search: { kind: "partial", term } }),
            persons.page(1, { ...EVERYONE, email: "nobody@shop.test" }),
            persons.page(1, { ...EVERYONE, properties: plan }),
            persons.count(1, { ...EVERYONE, properties: plan }),
            persons.keyEntries(1, 2001),
          ];
          for (const each of asked) {
            const { read } = yield* rowsReadBy(
              slowed<unknown, unknown, never>(each, 300),
            );
            expect(totalOf(read)).toBeGreaterThan(PEOPLE);
            expect(Math.max(...read)).toBeLessThan(PEOPLE * 3);
          }
          expect(yield* persons.count(1, EVERYONE)).toBe(PEOPLE + 1);
          expect(yield* persons.keyEntries(1, 2001)).toMatchObject([
            { distinctId: "ann@shop.test", key: "d:ann" },
          ]);
        }),
      );
    });
  },
);
