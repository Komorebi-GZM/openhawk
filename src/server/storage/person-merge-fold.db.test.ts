// posthog-foss e7c70865 rust/personhog-identity/src/service/merge.rs:658-715
import { PgClient } from "@effect/sql-pg";
import { describe, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import {
  commit,
  databaseLayer,
  freshFold,
  people,
  personOf,
  position,
  pages,
  query,
  raw,
  row,
} from "../testing/person-merge-fold-harness.ts";

const NOON = "2026-12-07T12:00:00.000Z";

const merged = (mergeAt: string) =>
  Effect.gen(function* merge() {
    yield* pages(
      [row("visit", "user", "2026-12-07T09:05:00.000Z")],
      [row("visit", "anon", "2026-12-07T11:05:00.000Z")],
    );
    const before = yield* people;
    expect(before.map((person) => person["last_seen_at"])).toEqual([
      "2026-12-07T11:00:00.000Z",
      "2026-12-07T09:00:00.000Z",
    ]);
    yield* pages([
      row("$identify", "user", mergeAt, { $anon_distinct_id: "anon" }),
    ]);
    return yield* people;
  });

const identifiedA = Effect.gen(function* identify() {
  yield* pages([
    row("$identify", "a", "2026-12-07T09:05:00.000Z", {
      $anon_distinct_id: "a-anon",
      $set: { plan: "pro", owner: "a" },
    }),
  ]);
  const personA = personOf(yield* people, "a");
  expect(personA).toEqual({
    ids: ["a", "a-anon"],
    properties: { plan: "pro", owner: "a" },
    is_identified: true,
    created_at: "2026-12-07T09:05:00.000Z",
    last_seen_at: "2026-12-07T09:00:00.000Z",
  });
  return personA;
});

const merges = () => [
  row("visit", "user", "2026-12-07T09:05:00.000Z", { $set: { first: 1 } }),
  row("visit", "anon", "2026-12-07T11:05:00.000Z", { $set: { second: 2 } }),
  row("$identify", "user", "2026-12-07T10:05:00.000Z", {
    $anon_distinct_id: "anon",
  }),
  row("$identify", "b", "2026-12-07T12:05:00.000Z", {
    $anon_distinct_id: "user",
  }),
  row("$merge_dangerously", "c", "2026-12-07T12:10:00.000Z", {
    alias: "user",
  }),
];

describe("person merges in the Basin fold", () => {
  layer(databaseLayer, { excludeTestServices: true })((suite) => {
    suite.layer(freshFold, { buildPerTest: true })((it) => {
      it.effect("moves each ID once when merges on one page follow on", () =>
        Effect.gen(function* () {
          yield* pages([
            ...["p", "a", "b", "c", "d"].map((id) => row("visit", id, NOON)),
            ...Array.from({ length: 100 }, (_unused, index) =>
              row("$merge_dangerously", `p${index}`, NOON, { alias: "p" }),
            ),
          ]);
          const sql = yield* PgClient.PgClient;
          const [moved] = yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* pages(
                [
                  ["a", "p"],
                  ["b", "a"],
                  ["c", "b"],
                  ["d", "c"],
                ].map(([into = "", alias]) =>
                  row("$merge_dangerously", into, NOON, { alias }),
                ),
              );
              return yield* query(
                "select n_tup_upd::int as ids from pg_stat_xact_user_tables where relname = 'person_distinct_ids'",
              );
            }),
          );
          expect(moved).toEqual({ ids: 104 });
          expect(yield* people).toMatchObject([{ is_identified: true }]);
        }),
      );

      describe("last_seen_at", () => {
        it.effect(
          "takes the source's later hour when the merge event lies between",
          () =>
            Effect.gen(function* test() {
              expect(yield* merged("2026-12-07T10:05:00.000Z")).toEqual([
                {
                  ids: ["anon", "user"],
                  properties: {},
                  is_identified: true,
                  created_at: "2026-12-07T09:05:00.000Z",
                  last_seen_at: "2026-12-07T11:00:00.000Z",
                },
              ]);
            }),
        );

        it.effect(
          "takes the source's later hour when the merge event is backdated",
          () =>
            Effect.gen(function* test() {
              expect(yield* merged("2026-12-07T07:00:00.000Z")).toEqual([
                {
                  ids: ["anon", "user"],
                  properties: {},
                  is_identified: true,
                  created_at: "2026-12-07T09:05:00.000Z",
                  last_seen_at: "2026-12-07T11:00:00.000Z",
                },
              ]);
            }),
        );

        it.effect(
          "keeps the target's later hour and the earlier created_at",
          () =>
            Effect.gen(function* test() {
              yield* pages(
                [row("visit", "anon", "2026-12-07T08:05:00.000Z")],
                [row("visit", "user", "2026-12-07T11:05:00.000Z")],
                [
                  row("$identify", "user", "2026-12-07T10:05:00.000Z", {
                    $anon_distinct_id: "anon",
                  }),
                ],
              );
              expect(yield* people).toEqual([
                {
                  ids: ["anon", "user"],
                  properties: {},
                  is_identified: true,
                  created_at: "2026-12-07T08:05:00.000Z",
                  last_seen_at: "2026-12-07T11:00:00.000Z",
                },
              ]);
            }),
        );

        it.effect(
          "gives the same person whether the rows share one page or not",
          () =>
            Effect.gen(function* test() {
              const rows = [
                row("visit", "user", "2026-12-07T09:05:00.000Z"),
                row("visit", "anon", "2026-12-07T11:05:00.000Z"),
                row("$identify", "user", "2026-12-07T10:05:00.000Z", {
                  $anon_distinct_id: "anon",
                }),
              ];
              yield* pages(rows);
              expect(yield* people).toEqual([
                {
                  ids: ["anon", "user"],
                  properties: {},
                  is_identified: true,
                  created_at: "2026-12-07T09:05:00.000Z",
                  last_seen_at: "2026-12-07T11:00:00.000Z",
                },
              ]);
            }),
        );
      });

      describe("an identified source and an unknown target", () => {
        it.effect("$identify keeps B a separate person with exactly [B]", () =>
          Effect.gen(function* test() {
            const personA = yield* identifiedA;
            yield* pages([
              row("$identify", "b", NOON, {
                $anon_distinct_id: "a",
                $set: { plan: "free" },
              }),
            ]);
            const after = yield* people;
            expect(after).toEqual([
              personA,
              {
                ids: ["b"],
                properties: { plan: "free" },
                is_identified: true,
                created_at: NOON,
                last_seen_at: NOON,
              },
            ]);
          }),
        );

        it.effect("$create_alias is refused the same way", () =>
          Effect.gen(function* test() {
            const personA = yield* identifiedA;
            yield* pages([row("$create_alias", "b", NOON, { alias: "a" })]);
            expect(yield* people).toEqual([
              personA,
              {
                ids: ["b"],
                properties: {},
                is_identified: true,
                created_at: NOON,
                last_seen_at: NOON,
              },
            ]);
          }),
        );

        it.effect("$merge_dangerously lets B join A", () =>
          Effect.gen(function* test() {
            yield* identifiedA;
            yield* pages([
              row("$merge_dangerously", "b", NOON, {
                alias: "a",
                $set: { plan: "free" },
              }),
            ]);
            expect(yield* people).toEqual([
              {
                ids: ["a", "a-anon", "b"],
                properties: { plan: "free", owner: "a" },
                is_identified: true,
                created_at: "2026-12-07T09:05:00.000Z",
                last_seen_at: NOON,
              },
            ]);
          }),
        );

        it.effect(
          "a refused B stays separate when A is identified earlier in the same page",
          () =>
            Effect.gen(function* test() {
              yield* pages([row("visit", "a", "2026-12-07T09:05:00.000Z")]);
              yield* pages([
                row("$identify", "a", "2026-12-07T10:05:00.000Z", {
                  $anon_distinct_id: "a-anon",
                }),
                row("$identify", "b", NOON, { $anon_distinct_id: "a" }),
              ]);
              const after = yield* people;
              expect(after.map((person) => person["ids"])).toEqual([
                ["a", "a-anon"],
                ["b"],
              ]);
            }),
        );

        it.effect(
          "a profile fence on A keeps a refused $identify from touching either person",
          () =>
            Effect.gen(function* test() {
              const personA = yield* identifiedA;
              yield* query(
                "insert into basin_erasure(project_id,distinct_id,profiles_through) values (1,'a','2026-12-07T13:00:00.000Z')",
              );
              yield* pages([
                row("$identify", "b", NOON, {
                  $anon_distinct_id: "a",
                  $set: { plan: "free" },
                }),
              ]);
              expect(yield* people).toEqual([personA]);
              const receipts = yield* query(
                "select count(*)::int as count from basin_receipts where event = '$identify'",
              );
              expect(receipts).toEqual([{ count: 2 }]);
            }),
        );

        it.effect("an unidentified source merges into B", () =>
          Effect.gen(function* test() {
            yield* pages([
              row("visit", "anon", "2026-12-07T09:05:00.000Z", {
                $set: { source: "ads" },
              }),
            ]);
            yield* pages([
              row("$identify", "b", NOON, {
                $anon_distinct_id: "anon",
                $set: { email: "b@x.io" },
              }),
            ]);
            expect(yield* people).toEqual([
              {
                ids: ["anon", "b"],
                properties: { source: "ads", email: "b@x.io" },
                is_identified: true,
                created_at: "2026-12-07T09:05:00.000Z",
                last_seen_at: NOON,
              },
            ]);
          }),
        );
      });

      describe("replay", () => {
        it.effect(
          "gives the same result when the same page is committed twice",
          () =>
            Effect.gen(function* test() {
              const rows = merges();
              yield* pages(rows);
              const once = yield* raw;
              expect(yield* commit(null, { next: position(1), rows })).toBe(
                false,
              );
              expect(yield* raw).toEqual(once);
              const receipts =
                "select uuid::text, event from basin_receipts order by 1, 2";
              const claimed = yield* query(receipts);
              expect(claimed).toHaveLength(rows.length);
              yield* pages(rows);
              expect(yield* raw).toEqual(once);
              expect(yield* query(receipts)).toEqual(claimed);
              expect(yield* people).toEqual([
                {
                  ids: ["anon", "c", "user"],
                  properties: { first: 1, second: 2 },
                  is_identified: true,
                  created_at: "2026-12-07T09:05:00.000Z",
                  last_seen_at: "2026-12-07T12:00:00.000Z",
                },
                {
                  ids: ["b"],
                  properties: {},
                  is_identified: true,
                  created_at: "2026-12-07T12:05:00.000Z",
                  last_seen_at: "2026-12-07T12:00:00.000Z",
                },
              ]);
            }),
        );
      });
    });
  });
});
