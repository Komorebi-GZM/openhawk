import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import {
  call,
  event,
  query,
  resetPersons,
  sinkLayer,
  write,
} from "../testing/persons-fixture.ts";
import { resetSentRows } from "../testing/projected-stream.ts";

const ANON2 = "0193f6d2-0000-7000-8000-00000000b002";

const Listed = Schema.Struct({
  next: Schema.NullOr(Schema.String),
  previous: Schema.NullOr(Schema.String),
  count: Schema.optionalKey(Schema.Int),
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      uuid: Schema.String,
      name: Schema.String,
      distinct_ids: Schema.Array(Schema.String),
      matched_fields: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});
const Retrieved = Schema.Struct({
  id: Schema.Int,
  uuid: Schema.String,
  name: Schema.String,
  distinct_ids: Schema.Array(Schema.String),
});

const listed = (path: string) =>
  Effect.flatMap(call(path), ({ body }) =>
    Schema.decodeUnknownEffect(Listed)(body),
  );

const names = (path: string) =>
  Effect.map(listed(path), ({ results }) =>
    results.map((person) => person.name).toSorted(),
  );

const retrieved = (id: string | number) =>
  Effect.flatMap(call(`/1/persons/${id}/`), ({ body }) =>
    Schema.decodeUnknownEffect(Retrieved)(body),
  );

const filter = (filters: unknown) =>
  `/1/persons/?search=pp-&properties=${encodeURIComponent(JSON.stringify(filters))}`;

const seed = Effect.gen(function* seedPeople() {
  resetSentRows();
  yield* resetPersons;
  for (const sent of [
    event("$pageview", ANON2),
    event("$identify", "zed", { $anon_distinct_id: ANON2 }),
    event("$create_alias", "zed", { alias: "aaa" }),
    event("$identify", "pp-2", {
      $set: { email: "p2@x.io", plan: "pro", age: 22 },
    }),
    event("$identify", "pp-3", {
      $set: { email: "p3@x.io", plan: "free", age: 23 },
    }),
    event("$identify", "pp-4", {
      $set: { email: "p4@x.io", plan: "pro", age: 24 },
    }),
    event("$identify", "pp-o", { $set: { email: "o@x.io" } }),
  ]) {
    yield* write([sent]);
  }
}).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer)));

beforeEach(() => seed);

const routeLayer = Layer.merge(adminLayer, testApp);

layer(routeLayer, { excludeTestServices: true })("persons as PostHog", (it) => {
  describe("ids and names", () => {
    it.effect(
      "retrieves by the integer id or the UUID, and answers the integer (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/person.py#L794-L810)",
      () =>
        Effect.gen(function* test() {
          const { results } = yield* listed("/1/persons/?distinct_id=zed");
          const uuid = results.at(0)?.uuid ?? "";
          expect(results.at(0)?.id).toBe(uuid);
          const byUuid = yield* retrieved(uuid);
          expect(byUuid).toMatchObject({ uuid });
          expect(yield* retrieved(byUuid.id)).toMatchObject({
            id: byUuid.id,
            uuid,
          });
          expect(yield* retrieved(`00${byUuid.id}`)).toMatchObject({ uuid });
          expect(
            yield* retrieved(uuid.replaceAll("-", "").toUpperCase()),
          ).toMatchObject({ uuid });
          expect((yield* call("/1/persons/-5/")).status).toBe(404);
          expect(yield* call("/1/persons/zed/")).toMatchObject({
            status: 400,
            body: {
              detail:
                "The ID provided does not look like a personID. If you are using a distinctId, please use /persons?distinct_id=zed instead.",
            },
          });
          expect(
            (yield* call(`/1/persons/${byUuid.id}/`, { method: "DELETE" }))
              .status,
          ).toBe(202);
          expect((yield* call(`/1/persons/${uuid}/`)).status).toBe(404);
        }),
    );

    it.effect(
      "lists distinct ids in the order they joined, anonymous ones last",
      () =>
        Effect.gen(function* test() {
          const { results } = yield* listed("/1/persons/?distinct_id=aaa");
          expect(results.at(0)).toMatchObject({
            distinct_ids: ["zed", "aaa", ANON2],
            name: "zed",
          });
          const person = yield* retrieved(results.at(0)?.uuid ?? "");
          expect(person).toMatchObject({
            distinct_ids: ["zed", "aaa", ANON2],
            name: "zed",
          });
        }),
    );

    it.effect(
      "gives a recording its person's integer id and only its own distinct id (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/products/session_replay/backend/models/session_recording.py#L33-L37)",
      () =>
        Effect.gen(function* test() {
          const { results } = yield* listed("/1/persons/?distinct_id=user-1");
          const person = yield* retrieved(results.at(0)?.uuid ?? "");
          yield* query(`insert into session_recordings
          (project_id, session_id, distinct_id, first_timestamp, last_timestamp, first_received_at)
          values (1, 'mine', 'user-1', now() - interval '1 hour', now(), now())`);
          const { body } = yield* call("/1/session_recordings/mine/");
          expect(body).toMatchObject({
            person: {
              id: person.id,
              uuid: person.uuid,
              distinct_ids: ["user-1"],
              name: "user-1",
            },
          });
        }),
    );

    it.effect("names persons by the project's display name properties", () =>
      Effect.gen(function* test() {
        yield* query(
          `update projects set settings = settings || '{"person_display_name_properties": ["plan"]}' where id = 1`,
        );
        expect(yield* names("/1/persons/?search=pp-")).toEqual([
          "free",
          "pp-o",
          "pro",
          "pro",
        ]);
      }),
    );
  });

  describe("pages", () => {
    it.effect(
      "links pages as PostHog: a full page has a next, offset 0 keeps the URL (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/utils.py#L2337-L2364)",
      () =>
        Effect.gen(function* test() {
          const first = yield* listed("/1/persons/?search=pp-&limit=2");
          expect(first.next).toMatch(
            /\/api\/projects\/1\/persons\/\?search=pp-&limit=2&offset=2$/u,
          );
          expect(first.previous).toBeNull();
          const second = yield* listed(
            "/1/persons/?search=pp-&limit=2&offset=2",
          );
          expect(second.next).toMatch(/\?search=pp-&limit=2&offset=4$/u);
          expect(second.previous).toMatch(/\?search=pp-&limit=2&offset=2$/u);
          const third = yield* listed(
            "/1/persons/?search=pp-&limit=2&offset=4",
          );
          expect(third.results).toEqual([]);
          expect(third.next).toBeNull();
          expect(third.previous).toMatch(/&offset=2$/u);
          expect(
            (yield* listed("/1/persons/?search=pp-&limit=3&offset=1")).next,
          ).toMatch(/offset=4$/u);
          expect(
            (yield* listed("/1/persons/?search=pp-&limit=3&offset=2")).next,
          ).toBeNull();
          expect(
            yield* listed("/1/persons/?search=pp-&include_total"),
          ).toMatchObject({ count: 4 });
          expect(
            yield* listed("/1/persons/?search=pp-&client_query_id=q1"),
          ).not.toHaveProperty("count");
        }),
    );

    it.effect(
      "refuses a limit that isn't an integer, and a CSV export (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/utils.py#L773-L787)",
      () =>
        Effect.gen(function* test() {
          expect(yield* call("/1/persons/?limit=abc")).toMatchObject({
            status: 400,
            body: {
              code: "invalid_input",
              detail: "'limit' must be an integer",
            },
          });
          expect((yield* call("/1/persons/?offset=x")).status).toBe(400);
          expect(
            (yield* names("/1/persons/?search=pp-&search=pp-")).length,
          ).toBe(4);
          expect(
            (yield* withIssueArchive(
              call("/1/error_tracking/issues/?limit=1&limit=2"),
            )).status,
          ).toBe(200);
          expect(
            (yield* withIssueArchive(
              call("/1/error_tracking/issues/?limit=abc"),
            )).status,
          ).toBe(200);
          expect((yield* call("/1/persons/?format=csv")).status).toBe(400);
          expect(
            (yield* call("/1/persons/?format=json&limit=%205")).status,
          ).toBe(200);
        }),
    );

    it.effect(
      "searches by text, not by identifier, once an email filter is set",
      () =>
        Effect.gen(function* test() {
          yield* write([
            event("$identify", "p3@x.io", { $set: { email: "z@x.io" } }),
          ]).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer)));
          expect(yield* names("/1/persons/?search=p3@x.io")).toEqual([
            "z@x.io",
          ]);
          expect(
            yield* names("/1/persons/?search=p3@x.io&email=p3@x.io"),
          ).toEqual(["p3@x.io"]);
          expect(yield* names("/1/persons/?search=pp-&email=")).toHaveLength(4);
        }),
    );

    it.effect(
      "tags search results with the fields the term is in (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/person.py#L719-L732)",
      () =>
        Effect.gen(function* test() {
          const { results } = yield* listed(
            "/1/persons/?search=p2&include_matched_fields=true",
          );
          expect(results.map((person) => person.matched_fields)).toEqual([
            ["email"],
          ]);
          const exact = yield* listed(
            "/1/persons/?search=pp-3&include_matched_fields=1",
          );
          expect(exact.results.at(0)?.matched_fields).toEqual(["distinct_id"]);
        }),
    );
  });

  describe("property filters", () => {
    it.effect.each<readonly [string, unknown, readonly string[]]>([
      [
        "exact",
        [{ key: "plan", value: "pro", operator: "exact", type: "person" }],
        ["p2", "p4"],
      ],
      [
        "exact on any of a list",
        [{ key: "plan", value: ["pro", "free"], type: "person" }],
        ["p2", "p3", "p4"],
      ],
      ["no operator", [{ key: "plan", value: "free", type: "person" }], ["p3"]],
      [
        "is_not, missing included",
        [{ key: "plan", value: "pro", operator: "is_not", type: "person" }],
        ["o", "p3"],
      ],
      [
        "is_set",
        [{ key: "plan", operator: "is_set", type: "person" }],
        ["p2", "p3", "p4"],
      ],
      [
        "is_not_set",
        [{ key: "plan", operator: "is_not_set", type: "person" }],
        ["o"],
      ],
      [
        "a number as text",
        [{ key: "age", value: "23", type: "person" }],
        ["p3"],
      ],
      [
        "gt as numbers",
        [{ key: "age", value: 22, operator: "gt", type: "person" }],
        ["p3", "p4"],
      ],
      [
        "lte as numbers",
        [{ key: "age", value: "22", operator: "lte" }],
        ["p2"],
      ],
      ["gt on text", [{ key: "plan", value: 1, operator: "gt" }], []],
      [
        "gt any bound",
        [{ key: "age", value: [30, 22], operator: "gt" }],
        ["p3", "p4"],
      ],
      [
        "a bound past float range",
        [{ key: "age", value: "1e400", operator: "lt" }],
        ["p2", "p3", "p4"],
      ],
      [
        "icontains",
        [{ key: "plan", value: "RO", operator: "icontains" }],
        ["p2", "p4"],
      ],
      [
        "not_icontains",
        [{ key: "plan", value: "RO", operator: "not_icontains" }],
        ["o", "p3"],
      ],
      [
        "regex",
        [{ key: "email", value: "^p[34]@", operator: "regex" }],
        ["p3", "p4"],
      ],
      [
        "not_regex",
        [{ key: "email", value: "^p[34]@", operator: "not_regex" }],
        ["o", "p2"],
      ],
      [
        "every filter",
        [
          { key: "plan", value: "pro" },
          { key: "age", value: 22, operator: "gt" },
        ],
        ["p4"],
      ],
      ["an empty filter ignored", [{}], ["o", "p2", "p3", "p4"]],
      [
        "a non-list ignored",
        { key: "plan", value: "pro" },
        ["o", "p2", "p3", "p4"],
      ],
    ])("filters by %s", ([, filters, expected]) =>
      Effect.gen(function* test() {
        const found = yield* names(filter(filters));
        expect(found.map((name) => name.split("@")[0])).toEqual(expected);
      }),
    );

    it.effect.each<readonly [string, string]>([
      [
        "an event filter",
        filter([{ key: "plan", value: "pro", type: "event" }]),
      ],
      [
        "an unknown operator",
        filter([{ key: "plan", value: "pro", operator: "bogus" }]),
      ],
      ["a filter with no key", filter([{ value: "pro" }])],
      ["a bad regex", filter([{ key: "plan", value: "(", operator: "regex" }])],
      [
        "a regex only JavaScript reads",
        filter([{ key: "plan", value: "(?<n>p)", operator: "regex" }]),
      ],
      ["text that isn't JSON", "/1/persons/?properties=notjson"],
    ])("refuses %s", ([, path]) =>
      Effect.gen(function* test() {
        expect(yield* call(path)).toMatchObject({
          status: 400,
          body: { attr: "properties" },
        });
      }),
    );
  });
});
