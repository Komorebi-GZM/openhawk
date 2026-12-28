import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import {
  event,
  idsOf,
  NOON,
  personCount,
  personOf,
  propertiesOf,
  query,
  services,
  write,
  resetPeople,
} from "../testing/person-writes-fixture.ts";

beforeEach(resetPeople);

layer(services, { excludeTestServices: true })("person merges", (it) => {
  it.effect("merges on $identify: the distinct_id person's values win", () =>
    Effect.gen(function* test() {
      yield* write([
        event(
          "a",
          "anon-1",
          { $set: { plan: "free", source: "ads" } },
          "2026-12-06T08:00:00.000Z",
        ),
        event("b", "user-1", { $set: { plan: "pro", email: "u@x.io" } }),
      ]);
      yield* write([
        event("$identify", "user-1", { $anon_distinct_id: "anon-1" }),
      ]);
      expect(yield* personCount).toBe(1);
      const person = yield* personOf("anon-1");
      expect(person).toMatchObject({
        is_identified: true,
        created_at: "2026-12-06T08:00:00.000Z",
      });
      expect(yield* propertiesOf("anon-1")).toEqual({
        plan: "pro",
        source: "ads",
        email: "u@x.io",
      });
      expect(yield* personOf("user-1")).toEqual(person);
    }),
  );

  it.effect("blocks the merge when the anonymous person is identified", () =>
    Effect.gen(function* test() {
      yield* write([
        event("$identify", "user-1", { $anon_distinct_id: "anon-1" }),
        event("a", "user-2", { $set: { plan: "pro" } }),
      ]);
      yield* write([
        event("$identify", "user-2", { $anon_distinct_id: "user-1" }),
      ]);
      expect(yield* personCount).toBe(2);
      expect(yield* personOf("user-1")).toMatchObject({ is_identified: true });
      expect(yield* personOf("user-2")).toMatchObject({
        is_identified: true,
        properties: { plan: "pro" },
      });
    }),
  );

  it.effect(
    "carries the source's later last_seen_at onto the merged person",
    () =>
      Effect.gen(function* test() {
        // posthog-foss e7c70865 rust/personhog-identity/tests/lifecycle_merge_tests.rs:2375-2400
        for (const [prefix, mergeAt] of [
          ["between", "2026-12-07T10:05:00.000Z"],
          ["backdated", "2026-12-07T07:00:00.000Z"],
        ] as const) {
          yield* write([
            event("a", `${prefix}-user`, {}, "2026-12-07T09:05:00.000Z"),
            event("b", `${prefix}-anon`, {}, "2026-12-07T11:05:00.000Z"),
          ]);
          yield* write([
            event(
              "$identify",
              `${prefix}-user`,
              { $anon_distinct_id: `${prefix}-anon` },
              mergeAt,
            ),
          ]);
          const person = yield* personOf(`${prefix}-user`);
          expect(person).toMatchObject({
            created_at: "2026-12-07T09:05:00.000Z",
            last_seen_at: "2026-12-07T11:00:00.000Z",
          });
          expect(yield* personOf(`${prefix}-anon`)).toEqual(person);
        }
        expect(yield* personCount).toBe(2);
      }),
  );

  it.effect(
    "keeps a new distinct_id out of an identified person on $identify",
    () =>
      Effect.gen(function* test() {
        // posthog-foss e7c70865 rust/personhog-identity/src/service/merge.rs:658-715
        yield* write([
          event(
            "$identify",
            "user-1",
            { $anon_distinct_id: "anon-1", $set: { plan: "pro" } },
            "2026-12-07T09:05:00.000Z",
          ),
        ]);
        const before = yield* personOf("user-1");
        yield* write([
          event("$identify", "user-2", {
            $anon_distinct_id: "user-1",
            $set: { plan: "free" },
          }),
        ]);
        expect(yield* personCount).toBe(2);
        expect(yield* idsOf("user-1")).toEqual(["anon-1", "user-1"]);
        expect(yield* idsOf("user-2")).toEqual(["user-2"]);
        expect(yield* personOf("user-1")).toEqual(before);
        expect(yield* personOf("user-2")).toMatchObject({
          is_identified: true,
          properties: { plan: "free" },
          created_at: NOON,
          last_seen_at: NOON,
        });
      }),
  );

  it.effect(
    "lets $merge_dangerously add a new distinct_id to an identified person",
    () =>
      Effect.gen(function* test() {
        yield* write([
          event("$identify", "user-1", { $anon_distinct_id: "anon-1" }),
        ]);
        yield* write([
          event("$merge_dangerously", "user-2", { alias: "user-1" }),
        ]);
        expect(yield* personCount).toBe(1);
        expect(yield* idsOf("user-2")).toEqual(["anon-1", "user-1", "user-2"]);
      }),
  );

  it.effect(
    "gives the same people when a refused $identify batch is retried",
    () =>
      Effect.gen(function* test() {
        yield* write([
          event("$identify", "user-1", { $anon_distinct_id: "anon-1" }),
        ]);
        const batch = [
          event("$identify", "user-2", { $anon_distinct_id: "user-1" }),
          event("$merge_dangerously", "user-3", { alias: "user-1" }),
        ];
        yield* write(batch);
        const snapshot =
          "select d.distinct_id, d.person_id::text, p.xmin::text as xmin from person_distinct_ids d join persons p on p.id = d.person_id order by d.distinct_id";
        const once = yield* query(snapshot);
        yield* write(batch);
        expect(yield* query(snapshot)).toEqual(once);
        expect(yield* idsOf("user-2")).toEqual(["user-2"]);
        expect(yield* idsOf("user-3")).toEqual(["anon-1", "user-1", "user-3"]);
      }),
  );

  it.effect("keeps both persons of a chain within one batch", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "a"), event("b", "b"), event("c", "c")]);
      yield* write([
        event("$identify", "b", { $anon_distinct_id: "a" }),
        event("$identify", "c", { $anon_distinct_id: "b" }),
      ]);
      const links = yield* query<{ readonly count: number }>(
        "select count(*)::int as count from person_distinct_ids",
      );
      expect(links.at(0)?.count).toBe(3);
      expect(yield* personCount).toBe(2);
    }),
  );

  it.effect("gives the same result when a batch is retried", () =>
    Effect.gen(function* test() {
      yield* write([event("a", "anon-1", { $set: { plan: "free" } })]);
      const batch = [
        event("$identify", "user-1", {
          $anon_distinct_id: "anon-1",
          $set: { email: "u@x.io" },
          $set_once: { source: "ads" },
          $unset: ["plan"],
        }),
        event(
          "b",
          "user-1",
          { $set: { visits: 1 } },
          "2026-12-07T13:05:00.000Z",
        ),
      ];
      yield* write(batch);
      const once = yield* personOf("user-1");
      const version = "select xmin::text as xmin from persons";
      const before = yield* query(version);
      yield* write(batch);
      expect(yield* personOf("user-1")).toEqual(once);
      expect(yield* query(version)).toEqual(before);
      expect(yield* personCount).toBe(1);
      expect(yield* propertiesOf("user-1")).toEqual({
        email: "u@x.io",
        source: "ads",
        visits: 1,
      });
    }),
  );

  it.effect("ignores a retried event that a later event has overtaken", () =>
    Effect.gen(function* test() {
      const free = event("a", "user-1", { $set: { plan: "free" } });
      yield* write([free]);
      yield* write([event("b", "user-1", { $set: { plan: "paid" } })]);
      yield* write([free]);
      expect(yield* propertiesOf("user-1")).toEqual({ plan: "paid" });
    }),
  );

  it.effect("applies an event repeated within one batch once", () =>
    Effect.gen(function* test() {
      const once = event("a", "user-1", { $set_once: { first: "a" } });
      const unset = event("b", "user-1", { $unset: ["first"] });
      yield* write([once, unset, once]);
      expect(yield* propertiesOf("user-1")).toEqual({});
    }),
  );
});
