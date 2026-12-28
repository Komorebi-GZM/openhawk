import { expect } from "@effect/vitest";
import { DateTime, Effect, Option } from "effect";

import { onEachDatabase } from "../server/testing/databases.ts";
import {
  eraseProfile,
  personId,
  seedPerson,
  seedPersons,
} from "../server/testing/persons.ts";
import { addProject } from "../server/testing/projects.ts";
import { Persons } from "./persons.ts";
import type { PersonPage } from "./persons.ts";

const EVERYONE: PersonPage = {
  distinctId: undefined,
  email: undefined,
  search: undefined,
  properties: [],
  limit: 100,
  offset: 0,
};

const LONG_AGO = "2026-01-01T00:00:00.000Z";

const numbersOf = (rows: readonly { readonly pk: number }[]) =>
  rows.map(({ pk }) => pk);

const listed = (page: Partial<PersonPage>) =>
  Effect.gen(function* () {
    const persons = yield* Persons;
    const asked = { ...EVERYONE, ...page };
    const rows = numbersOf(yield* persons.page(1, asked));
    if (asked.limit >= 100 && asked.offset === 0) {
      expect(yield* persons.count(1, asked)).toBe(rows.length);
    }
    return rows;
  });

const partial = (term: string) => listed({ search: { kind: "partial", term } });

onEachDatabase("Persons", (it) => {
  it.effect("reads one person by UUID or number, and only in its project", () =>
    Effect.gen(function* () {
      const persons = yield* Persons;
      yield* addProject("phc_a", {
        settings: { person_display_name_properties: ["nick", "email"] },
      });
      yield* addProject("phc_b");
      const properties = {
        email: "a@b.test",
        size: 1.5,
        deep: { list: [null, true] },
      };
      yield* seedPerson(7, { properties, ids: ["late", "early", "é"] });
      yield* seedPerson(8, { project: 2, ids: [] });
      const person = Option.getOrThrow(yield* persons.get(1, personId(7)));
      expect(person).toMatchObject({
        id: personId(7),
        pk: 7,
        displayNameProperties: ["nick", "email"],
        properties,
        lastSeenAt: null,
        isIdentified: false,
        distinctIds: ["late", "early", "é"],
      });
      expect(DateTime.formatIso(person.createdAt)).toBe(
        "2026-12-01T00:00:00.007Z",
      );
      expect(yield* persons.get(1, "7")).toEqual(Option.some(person));
      expect(yield* persons.get(1, personId(7).toUpperCase())).toEqual(
        Option.some(person),
      );
      expect(yield* persons.get(1, personId(8))).toEqual(Option.none());
      expect(yield* persons.get(1, "8")).toEqual(Option.none());
      expect(yield* persons.get(2, "8")).toMatchObject({
        value: { distinctIds: [], displayNameProperties: null },
      });
      expect(
        numbersOf(yield* persons.byDistinctIds(1, ["é", "early", "nobody"])),
      ).toEqual([7]);
      expect(yield* persons.byDistinctIds(1, [])).toEqual([]);
      expect(yield* persons.byDistinctIds(2, ["early"])).toEqual([]);
    }),
  );

  it.effect("lists the newest first and pages through ties by UUID", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      const createdAt = "2026-12-02T00:00:00.000Z";
      yield* seedPerson(1);
      yield* seedPerson(2, { createdAt });
      yield* seedPerson(3, { createdAt });
      const ids = ["late", "early", "é"];
      yield* seedPerson(4, { createdAt: "2026-12-03T00:00:00.000Z", ids });
      yield* seedPerson(5, { project: 2 });
      expect(yield* listed({})).toEqual([4, 3, 2, 1]);
      expect(yield* listed({ limit: 2, offset: 1 })).toEqual([3, 2]);
      const persons = yield* Persons;
      const newest = yield* persons.page(1, { ...EVERYONE, limit: 2 });
      expect(newest.map(({ distinctIds }) => distinctIds)).toEqual([
        ids,
        ["user-3"],
      ]);
      expect(yield* listed({ distinctId: "user-2" })).toEqual([2]);
      expect(yield* listed({ distinctId: "user-5" })).toEqual([]);
      const properties = [{ key: "email", operator: "is_not_set" as const }];
      expect(yield* listed({ properties })).toEqual([4, 3, 2, 1]);
      expect(yield* listed({ properties, limit: 2, offset: 1 })).toEqual([
        3, 2,
      ]);
      const chosen = [personId(1), personId(3), personId(5)];
      expect(yield* listed({ search: { kind: "ids", ids: chosen } })).toEqual([
        3, 1,
      ]);
      expect(yield* listed({ search: { kind: "ids", ids: [] } })).toEqual([]);
    }),
  );

  it.effect("searches email, name, UUID and distinct IDs in any case", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedPerson(1, { properties: { email: "Ann_Lee@Shop.test" } });
      yield* seedPerson(2, { properties: { name: "ÉMILIE ŁUKASZ" } });
      yield* seedPerson(3, { properties: { name: { first: "Zed", age: 4 } } });
      yield* seedPerson(4, { ids: ["plain", "Straße-ΟΔΟΣ"] });
      yield* seedPerson(5, { properties: { other: "Ann" } });
      yield* seedPerson(6, { properties: { name: "100% Kelvin \u212A" } });
      yield* seedPerson(7, { properties: { Email: "Jo@Shop.test" } });
      yield* seedPerson(8, { ids: [String.raw`CORP\alice`] });
      expect(yield* partial("ann")).toEqual([1]);
      expect(yield* partial("jo@shop")).toEqual([7]);
      expect(yield* partial("émilie łu")).toEqual([2]);
      expect(yield* partial("emilie")).toEqual([]);
      expect(yield* partial("STRASSE")).toEqual([]);
      expect(yield* partial("straẞe-οδοσ")).toEqual([4]);
      expect(yield* partial("000000003")).toEqual([3]);
      expect(yield* partial('"age": 4, "first": "zed"')).toEqual([3]);
      expect(yield* partial("kelvin k")).toEqual([6]);
      expect(yield* partial("ann%shop")).toEqual([1]);
      expect(yield* partial("a_n_l_e")).toEqual([1]);
      expect(yield* partial(String.raw`ann\_lee`)).toEqual([1]);
      expect(yield* partial(String.raw`ann\%shop`)).toEqual([]);
      expect(yield* partial("lee@shop.test".repeat(20))).toEqual([]);
      expect(yield* partial("%")).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
      expect(yield* partial(String.raw`corp\alice`)).toEqual([8]);
      expect(yield* partial("corp\\")).toEqual([8]);
      expect(yield* partial("plain'); --")).toEqual([]);
    }),
  );

  it.effect("matches a search longer than 50 bytes with wildcards in it", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const long = `some_long.name-of-a-user_${"x".repeat(60)}@example.test`;
      yield* seedPerson(1, { properties: { email: long } });
      yield* seedPerson(2, {
        properties: { email: long.replace("some", "same") },
      });
      expect(yield* partial(long.toUpperCase())).toEqual([1]);
      expect(yield* partial(long.replaceAll("_", "-"))).toEqual([]);
      expect(yield* partial(long.replace("name", "____"))).toEqual([1]);
    }),
  );

  it.effect("puts exact hits before the persons that contain the term", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const email = "bob@shop.test";
      yield* seedPerson(1, { ids: [email], properties: { email } });
      yield* seedPerson(2, { properties: { email: `x${email}` } });
      yield* seedPerson(3, { ids: ["3", `${email}.uk`] });
      yield* seedPerson(4, { properties: { name: email.toUpperCase() } });
      const persons = yield* Persons;
      expect(yield* persons.identifierHits(1, email)).toMatchObject([
        { id: personId(1), field: "distinct_id" },
      ]);
      yield* seedPerson(5, { ids: [personId(4)] });
      expect(yield* persons.identifierHits(1, personId(4))).toMatchObject([
        { id: personId(4), field: "id" },
        { id: personId(5), field: "distinct_id" },
      ]);
      expect(yield* persons.identifierHits(2, email)).toEqual([]);
      const search = {
        kind: "idsThenContaining" as const,
        ids: [personId(1)],
        term: email,
      };
      expect(yield* listed({ search })).toEqual([1, 4, 2]);
      expect(yield* listed({ search, limit: 2, offset: 1 })).toEqual([4, 2]);
      yield* seedPerson(6, { properties: { Email: email } });
      expect(yield* listed({ search })).toEqual([1, 6, 4, 2]);
      expect(yield* listed({ email })).toEqual([1]);
      expect(yield* listed({ email: email.toUpperCase() })).toEqual([]);
    }),
  );

  it.effect("finds the few matches among thousands of persons", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seedPersons(10, 4300);
      yield* seedPerson(1, { properties: { code: "7x" }, createdAt: LONG_AGO });
      yield* seedPerson(9999, { properties: { code: "5x" } });
      const properties = [
        { key: "code", value: String.raw`^\d+x$`, operator: "regex" as const },
      ];
      expect(yield* listed({ properties })).toEqual([9999, 1]);
      expect(yield* listed({ properties, limit: 1, offset: 1 })).toEqual([1]);
      const persons = yield* Persons;
      const others = {
        ...EVERYONE,
        properties: [
          { ...properties[0], key: "code", operator: "not_regex" as const },
        ],
      };
      expect(yield* persons.count(1, others)).toBe(4291);
      expect(
        numbersOf(yield* persons.page(1, { ...others, offset: 4289 })),
      ).toEqual([11, 10]);
    }),
  );

  it.effect(
    "names the key a person's events carry, and who sent an event",
    () =>
      Effect.gen(function* () {
        const persons = yield* Persons;
        yield* addProject("phc_a");
        yield* seedPerson(1, {
          ids: ["first", "second"],
          properties: { email: null, name: ["x"], username: true, plan: "pro" },
        });
        yield* seedPerson(2, { ids: ["again"], generation: 2 });
        yield* seedPerson(3, { ids: [] });
        expect(yield* persons.eventKey(1, "1")).toEqual(Option.some("d:first"));
        expect(yield* persons.eventKey(1, personId(2))).toEqual(
          Option.some(personId(2)),
        );
        expect(yield* persons.eventKey(1, "3")).toEqual(Option.none());
        expect(yield* persons.eventKey(2, "1")).toEqual(Option.none());
        yield* eraseProfile("again", [
          { through: "2026-12-01T00:00:00.000Z", key: null },
          { through: "2026-12-02T00:00:00.120Z", key: "old key" },
        ]);
        const people = yield* persons.eventPeople(1, [
          "second",
          "gone",
          "again",
        ]);
        expect(
          Object.fromEntries(
            people.map(({ distinctId, ...rest }) => [distinctId, rest]),
          ),
        ).toEqual({
          second: {
            person: {
              is_identified: false,
              distinct_ids: ["first"],
              properties: { email: null, name: ["x"], username: true },
            },
            retiredThrough: null,
          },
          gone: { person: null, retiredThrough: null },
          again: {
            person: {
              is_identified: false,
              distinct_ids: ["again"],
              properties: {},
            },
            retiredThrough: "2026-12-02T00:00:00.120000Z",
          },
        });
      }),
  );

  it.effect("lists only the distinct IDs whose key is not their own", () =>
    Effect.gen(function* () {
      const persons = yield* Persons;
      yield* addProject("phc_a");
      yield* seedPerson(1, { ids: ["root", "alias"] });
      yield* seedPerson(2, { ids: ["reborn"], generation: 1 });
      const retired = [
        { through: "2026-12-01T00:00:00.000Z", key: null },
        { through: "2026-12-02T00:00:00.000Z", key: "k" },
      ];
      yield* eraseProfile("reborn", retired.slice(0, 1));
      yield* eraseProfile("nobody", retired);
      const micros = (at: number) => ({
        ...retired[at],
        through: `2026-12-0${at + 1}T00:00:00.000000Z`,
      });
      const found = yield* persons.keyEntries(1, 10);
      expect(found).toHaveLength(3);
      expect(found).toEqual(
        expect.arrayContaining([
          { distinctId: "alias", key: "d:root", generation: 0, retired: null },
          {
            distinctId: "reborn",
            key: personId(2),
            generation: 1,
            retired: [micros(0)],
          },
          {
            distinctId: "nobody",
            key: null,
            generation: 2,
            retired: [micros(0), micros(1)],
          },
        ]),
      );
      expect(yield* persons.keyEntries(1, 2)).toHaveLength(2);
      expect(yield* persons.keyEntries(2, 10)).toEqual([]);
      expect(
        yield* persons.generations(1, ["nobody", "alias", "reborn"]),
      ).toEqual(
        new Map([
          ["nobody", 2],
          ["reborn", 1],
        ]),
      );
    }),
  );
});
