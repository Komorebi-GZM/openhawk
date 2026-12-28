import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { capturedProject } from "../testing/captured-project.ts";
import {
  onEachDatabase,
  portableSql,
  TestDatabase,
} from "../testing/databases.ts";
import { capturedLogs } from "../testing/logs.ts";

const HOUR = 3_600_000;
const LATEST = Math.floor(Date.now() / HOUR) * HOUR - HOUR;
const before = (hours: number) => new Date(LATEST - hours * HOUR).toISOString();

const NOON = "2026-12-07T12:00:00.000Z";
const EVE = "2026-12-06T12:00:00.000Z";

const Listed = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      distinct_ids: Schema.Array(Schema.String),
      created_at: Schema.DateFromString,
    }),
  ),
});

const visit = (distinctId: string, $browser: string) => ({
  event: "$pageview",
  distinct_id: distinctId,
  properties: { $browser },
});

const merge = (into: string, from: string) => ({
  event: "$merge_dangerously",
  distinct_id: into,
  properties: { alias: from, $set: { merged: from } },
});

const addIds = (distinctId: string, count: number) =>
  Effect.gen(function* () {
    const { dialect } = yield* TestDatabase;
    const [column, value] = dialect === "d1" ? [", seq", ", i"] : ["", ""];
    yield* portableSql(
      `insert into person_distinct_ids (project_id, distinct_id, person_id${column})
        with recursive n(i) as (select 1 union all select i + 1 from n where i < ${count})
        select 1, l.distinct_id || i, l.person_id${value} from n
          cross join person_distinct_ids l where l.distinct_id = '${distinctId}'`,
    );
  });

const listed = Schema.decodeUnknownEffect(Listed);

onEachDatabase("A person that is captured", (it) => {
  it.effect("keeps its creation time when an earlier sign-in adds an ID", () =>
    Effect.gen(function* () {
      const { read, send } = yield* capturedProject;
      yield* send({
        event: "visit",
        distinct_id: "ana",
        timestamp: before(1),
      });
      yield* send({
        event: "$identify",
        distinct_id: "ana",
        timestamp: before(30),
        properties: { $anon_distinct_id: "new" },
      });
      const { results } = yield* listed(yield* read("persons/"));
      expect(
        results.map((person) => ({
          ids: person.distinct_ids.toSorted(),
          created: person.created_at.toISOString(),
        })),
      ).toEqual([{ ids: ["ana", "new"], created: before(1) }]);
    }),
  );

  it.effect("is deleted by its ID with or without dashes", () =>
    Effect.gen(function* () {
      const { read, send, sql } = yield* capturedProject;
      yield* send(
        { event: "visit", distinct_id: "ana" },
        { event: "visit", distinct_id: "bob" },
      );
      const [first, second] = (yield* listed(yield* read("persons/"))).results;
      expect(
        yield* read("persons/bulk_delete/", {
          ids: [first?.id, second?.id.replaceAll("-", "")],
          delete_events: true,
        }),
      ).toMatchObject({ persons_found: 2, persons_deleted: 2 });
      expect(yield* read("persons/")).toMatchObject({ results: [] });
      expect(yield* sql("select count() from events")).toEqual([[0]]);
    }),
  );

  for (const [change, browser] of [
    [{ $unset: ["$browser"] }, "Chrome"],
    [{ $set: { plan: "pro" } }, "Firefox"],
  ] as const) {
    it.effect(
      `has ${browser} after ${JSON.stringify(change)} and a visit, on one page or two`,
      () =>
        Effect.gen(function* () {
          const { capture, foldPage, people, send } = yield* capturedProject;
          const edits = (distinctId: string) => [
            { event: "save", distinct_id: distinctId, properties: change },
            visit(distinctId, "Chrome"),
          ];
          yield* send(visit("ana", "Firefox"), visit("bob", "Firefox"));
          yield* foldPage(yield* capture(...edits("ana")));
          for (const edit of edits("bob")) {
            yield* send(edit);
          }
          const has = { properties: { $browser: browser } };
          expect(yield* people).toMatchObject([
            { ids: ["ana"], ...has },
            { ids: ["bob"], ...has },
          ]);
        }),
    );
  }

  // posthog-foss e7c70865 rust/personhog-leader/src/service.rs:1946-1961
  for (const [title, added, kept, expected] of [
    ["ignores one from before 1970", "1969-06-01T00:00:00.000Z", NOON, NOON],
    ["ignores one from the epoch", "1970-01-01T00:00:00.000Z", NOON, NOON],
    [
      "takes one from just after the epoch",
      "1970-01-01T00:00:00.001Z",
      NOON,
      "1970-01-01T00:00:00.001Z",
    ],
    ["takes an earlier one", EVE, NOON, EVE],
    [
      "keeps its own from before 1970",
      EVE,
      "1969-06-01T00:00:00.000Z",
      "1969-06-01T00:00:00.000Z",
    ],
  ] as const) {
    it.effect(`${title} when another person's creation time is merged in`, () =>
      Effect.gen(function* () {
        const { read, send } = yield* capturedProject;
        yield* send(
          { event: "visit", distinct_id: "ana" },
          { event: "visit", distinct_id: "anon" },
        );
        for (const [root, createdAt] of [
          ["anon", added],
          ["ana", kept],
        ]) {
          yield* portableSql(
            `update persons set created_at = '${createdAt}' where root_distinct_id = '${root}'`,
          );
        }
        yield* send({
          event: "$identify",
          distinct_id: "ana",
          properties: { $anon_distinct_id: "anon" },
        });
        const { results } = yield* listed(yield* read("persons/"));
        expect(
          results.map((person) => person.created_at.toISOString()),
        ).toEqual([expected]);
      }),
    );
  }

  // PostHog e7c70865 nodejs/src/ingestion/config.ts:337
  it.effect("is merged into another with at most 10,000 IDs", () =>
    Effect.gen(function* () {
      const { people, send, sql } = yield* capturedProject;
      yield* send(
        ...["ana", "bob", "cy", "dee"].map((distinctId) => ({
          event: "visit",
          distinct_id: distinctId,
        })),
      );
      yield* addIds("bob", 9999);
      yield* addIds("dee", 10_000);
      const logs = capturedLogs();
      yield* logs.capture(send(merge("ana", "bob"), merge("cy", "dee")));
      expect(
        (yield* people).map(({ ids, properties }) => [
          ids[0],
          ids.length,
          properties,
        ]),
      ).toEqual([
        ["ana", 10_001, { merged: "bob" }],
        ["cy", 1, { merged: "dee" }],
        ["dee", 10_001, {}],
      ]);
      expect(yield* sql("select count() from events")).toEqual([[6]]);
      expect(
        logs.lines.filter((line) => line.includes("fold skipped merges")),
      ).toEqual([expect.stringContaining('"count":1')]);
    }),
  );
});
