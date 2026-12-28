import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { capturedProject } from "../testing/captured-project.ts";
import type { Sent } from "../testing/captured-project.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";

const identify = (set: object, key = "acme"): Sent => ({
  event: "$groupidentify",
  distinct_id: "ana",
  properties: { $group_type: "org", $group_key: key, $group_set: set },
});

const createdAt = Schema.decodeUnknownEffect(
  Schema.Struct({ created_at: Schema.DateFromString }),
);

const listed = Schema.decodeUnknownEffect(
  Schema.Struct({
    next: Schema.NullOr(Schema.String),
    results: Schema.Array(Schema.Struct({ group_key: Schema.String })),
  }),
);

const created = (year: number) =>
  Array.from({ length: 101 }, (_unused, index) => ({
    ...identify({}, `${year}-${index}`),
    timestamp: `${year}-01-01T00:00:00.000Z`,
  }));

onEachDatabase("A group that is captured", (it) => {
  it.effect("takes a small change that follows one that is too large", () =>
    Effect.gen(function* () {
      const { read, send } = yield* capturedProject;
      const blob = "x".repeat(680_000);
      yield* send(identify({ blob, plan: "free" }));
      yield* send(
        identify({ extra: "y".repeat(400_000) }),
        identify({ plan: "pro" }),
      );
      expect(
        yield* read("groups/find/?group_type_index=0&group_key=acme"),
      ).toMatchObject({ group_properties: { blob, plan: "pro" } });
    }),
  );

  it.effect(
    "isn't created later than now when the sender's clock is ahead",
    () =>
      Effect.gen(function* () {
        const { read, send } = yield* capturedProject;
        const ahead = new Date(Date.now() + 3_600_000).toISOString();
        yield* send({ ...identify({ plan: "pro" }), timestamp: ahead });
        const group = yield* createdAt(
          yield* read("groups/find/?group_type_index=0&group_key=acme"),
        );
        expect(group.created_at.getTime()).toBeLessThanOrEqual(Date.now());
      }),
  );

  it.effect("is listed once, also when it was created long ago", () =>
    Effect.gen(function* () {
      const { read, send } = yield* capturedProject;
      yield* portableSql("update projects set event_retention_days = 36500");
      const sent = [...created(1960), ...created(1970), ...created(2000)];
      yield* send(...sent);
      const keys: string[] = [];
      let search = "?group_type_index=0";
      for (let page = 0; page < 4; page += 1) {
        const { next, results } = yield* listed(
          yield* read(`groups/${search}`),
        );
        keys.push(...results.map(({ group_key: key }) => key));
        search = next === null ? "" : new URL(next).search;
      }
      expect(search).toBe("");
      expect(keys).toHaveLength(sent.length);
      expect(new Set(keys)).toEqual(
        new Set(sent.map(({ properties }) => properties?.["$group_key"])),
      );
    }),
  );

  it.effect("takes the last free type before the event's other groups", () =>
    Effect.gen(function* () {
      const { read, send } = yield* capturedProject;
      yield* send({
        event: "visit",
        distinct_id: "ana",
        properties: { $groups: { app: "a", site: "b", plan: "c", label: "d" } },
      });
      const change = identify({ tier: "paid" });
      yield* send({
        ...change,
        properties: { ...change.properties, $groups: { team: "blue" } },
      });
      expect(
        yield* read("groups/find/?group_type_index=4&group_key=acme"),
      ).toMatchObject({ group_properties: { tier: "paid" } });
      expect(yield* read("groups_types/")).toMatchObject(
        ["app", "site", "plan", "label", "org"].map((type) => ({
          group_type: type,
        })),
      );
    }),
  );
});
