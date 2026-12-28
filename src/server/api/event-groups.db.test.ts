import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { withIssueArchive } from "../testing/issue-archive.ts";
import {
  call,
  event,
  resetPersons,
  sinkLayer,
  write,
} from "../testing/persons-fixture.ts";
import { resetSentRows } from "../testing/projected-stream.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";

const EVER = "1970-01-01T00:00:00Z";

const Listing = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      event: Schema.String,
      properties: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
});
const Types = Schema.Array(
  Schema.Struct({ group_type: Schema.String, group_type_index: Schema.Int }),
);

const groupKeys = (properties: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(properties).filter(([key]) => /^\$group_\d+$/u.test(key)),
  );

const eventGroups = Effect.gen(function* () {
  const { status, body } = yield* withIssueArchive(
    call(`/1/events/?limit=1000&after=${EVER}`),
  );
  expect(status).toBe(200);
  const { results } = yield* Schema.decodeUnknownEffect(Listing)(body);
  return new Map(
    results.map((row) => [row.event, groupKeys(row.properties)] as const),
  );
});

const SqlRows = Schema.Struct({
  results: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
});

const sqlGroups = Effect.gen(function* () {
  const { status, body } = yield* withIssueArchive(
    call("/1/query/", {
      method: "POST",
      body: {
        query: {
          kind: "HogQLQuery",
          query:
            "select event, $group_0 from events where timestamp >= '2026-12-01' and timestamp < '2026-12-31' and event in ('full', 'before', 'after') order by event",
        },
      },
    }),
    hawkqlSyntax,
  );
  expect(status).toBe(200);
  return (yield* Schema.decodeUnknownEffect(SqlRows)(body)).results;
});

const types = Effect.gen(function* () {
  const { status, body } = yield* call("/1/groups_types/");
  expect(status).toBe(200);
  return (yield* Schema.decodeUnknownEffect(Types)(body)).map(
    (row) => [row.group_type, row.group_type_index] as const,
  );
});

beforeEach(() =>
  Effect.gen(function* () {
    resetSentRows();
    yield* resetPersons;
  }).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer))),
);

layer(Layer.mergeAll(sinkLayer, adminLayer, testApp), {
  excludeTestServices: true,
})((it) => {
  describe("$group_<index> on listed events", () => {
    it.effect(
      "fills the five type slots in order of first sight and ignores a sixth type",
      () =>
        Effect.gen(function* () {
          const keys: Record<string, string> = {
            organization: "o1",
            team: "t1",
            project: "p1",
            region: "r1",
            plan: "pl1",
            overflow: "x",
          };
          for (const [type, key] of Object.entries(keys)) {
            yield* write([
              event("$groupidentify", "grp", {
                $group_type: type,
                $group_key: key,
                $group_set: type === "plan" ? { tier: "gold" } : {},
              }),
            ]);
          }
          yield* write([event("grouped", "grp", { $groups: keys })]);
          expect(yield* types).toEqual([
            ["organization", 0],
            ["team", 1],
            ["project", 2],
            ["region", 3],
            ["plan", 4],
          ]);
          expect((yield* eventGroups).get("grouped")).toEqual({
            $group_0: "o1",
            $group_1: "t1",
            $group_2: "p1",
            $group_3: "r1",
            $group_4: "pl1",
          });
        }),
    );

    it.effect(
      "stamps the first event of a new group type, which creates the mapping",
      () =>
        Effect.gen(function* () {
          yield* write([
            event("first", "gfirst", { $groups: { company: "c1" } }),
          ]);
          yield* write([
            event("second", "gfirst", { $groups: { company: "c2" } }),
          ]);
          // posthog-foss e7c70865 process-groups-step.ts:50
          yield* write([
            event("personless", "gfirst", {
              $groups: { company: "c3" },
              $process_person_profile: false,
            }),
          ]);
          expect(yield* types).toEqual([["company", 0]]);
          const listed = yield* eventGroups;
          expect(listed.get("first")).toEqual({ $group_0: "c1" });
          expect(listed.get("second")).toEqual({ $group_0: "c2" });
          expect(listed.get("personless")).toEqual({});
          expect(listed.get("$pageview")).toEqual({});
        }),
    );

    it.effect(
      "overwrites a client-sent $group_<index> with the mapped key, as PostHog does",
      () =>
        Effect.gen(function* () {
          yield* write([
            event("mixed", "gmix", {
              $groups: { company: "c9" },
              $group_0: "spoofed",
              $group_3: "kept",
            }),
          ]);
          const listed = yield* eventGroups;
          expect(listed.get("mixed")).toMatchObject({
            $group_0: "c9",
            $group_3: "kept",
          });
        }),
    );

    it.effect(
      "keeps the slot each event had when it arrived after a group type is reassigned, as PostHog does",
      () =>
        Effect.gen(function* () {
          const full = {
            organization: "o1",
            team: "t1",
            project: "p1",
            region: "r1",
            plan: "pl1",
          };
          yield* write([event("full", "gslot", { $groups: full })]);
          yield* write([
            event("before", "gslot", {
              $groups: { organization: "o2", company: "c2" },
            }),
          ]);
          const reassigned = yield* call("/1/", {
            method: "PATCH",
            body: {
              reassign_group_type: {
                index: 0,
                from: "organization",
                to: "company",
                discard_old_profiles: true,
              },
            },
          });
          expect(reassigned.status).toBe(200);
          yield* write([
            {
              ...event("after", "gslot", {
                $groups: { organization: "o3", company: "c3" },
              }),
              receivedAt: new Date(Date.now() + 60_000).toISOString(),
            },
          ]);
          const listed = yield* eventGroups;
          expect(listed.get("full")).toEqual({
            $group_0: "o1",
            $group_1: "t1",
            $group_2: "p1",
            $group_3: "r1",
            $group_4: "pl1",
          });
          expect(listed.get("before")).toEqual({ $group_0: "o2" });
          expect(listed.get("after")).toEqual({ $group_0: "c3" });
          expect(yield* sqlGroups).toEqual([
            ["after", "c3"],
            ["before", "o2"],
            ["full", "o1"],
          ]);
        }),
    );
  });
});
