import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const TOKEN = "phc_a";
const KEY = "phx_test_key";
const HOUR_MS = 3_600_000;
const NOW = Date.now();

const Page = Schema.Struct({
  nextOffset: Schema.optionalKey(Schema.Int),
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      description: Schema.String,
      library: Schema.NullOr(Schema.String),
      aggregations: Schema.Struct({
        occurrences: Schema.Finite,
        users: Schema.Finite,
        sessions: Schema.Finite,
      }),
    }),
  ),
});

const thrown = (value: string, ...hoursAgo: readonly number[]) =>
  hoursAgo.map((hours) => ({
    event: "$exception",
    distinct_id: "user-1",
    timestamp: new Date(NOW - hours * HOUR_MS).toISOString(),
    properties: {
      $exception_list: [{ type: "Error", value }],
      $exception_fingerprint: value,
    },
  }));

const seen = (
  value: string,
  hoursAgo: number,
  person: string,
  library: string,
  session?: string,
) =>
  thrown(value, hoursAgo).map(({ properties, event, timestamp }) => ({
    event,
    timestamp,
    distinct_id: person,
    properties: Object.assign(
      properties,
      { $lib: library },
      session === undefined ? {} : { $session_id: session },
    ),
  }));

const LOUDEST = [
  ...thrown("once loud", 240, 241, 242, 243, 1),
  ...thrown("loud", 5, 6, 7),
  ...thrown("pair a", 3, 4),
  ...thrown("pair b", 3, 4),
  ...thrown("quiet", 2),
];

const seeded = Effect.fn("seeded")(function* seeded(
  batch: readonly ReturnType<typeof thrown>[number][],
) {
  yield* addProject(TOKEN);
  yield* addKey(KEY);
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  yield* api.call("/batch/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: TOKEN, batch }),
  });
  yield* api.fold;
  const page = (asked: Readonly<Record<string, string | number>>) =>
    Effect.gen(function* () {
      const { body } = yield* api.call(
        "/api/projects/1/error_tracking/query/issues/",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${KEY}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ orderBy: "last_seen", ...asked }),
        },
      );
      return yield* Schema.decodeUnknownEffect(Page)(body);
    });
  const rename = (description: string, name: string) =>
    Effect.gen(function* () {
      const { results } = yield* page({ limit: 100 });
      const id = results.find((issue) => issue.description === description)?.id;
      const { status } = yield* api.call(
        `/api/projects/1/error_tracking/issues/${id}/`,
        {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${KEY}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ name }),
        },
      );
      expect(status).toBe(200);
      return yield* Effect.fromNullishOr(id);
    });
  const walk = (asked: Readonly<Record<string, string>> = {}) =>
    Effect.gen(function* () {
      const shown: (readonly [string, number])[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const found: typeof Page.Type = yield* page({
          ...asked,
          limit: 2,
          offset,
        });
        shown.push(
          ...found.results.map(
            ({ description, aggregations }) =>
              [description, aggregations.occurrences] as const,
          ),
        );
        offset = found.nextOffset;
      }
      expect(new Set(shown.map(([name]) => name)).size).toBe(shown.length);
      return shown.map(([name, occurrences]) => [
        name.replace(/ [ab]$/u, ""),
        occurrences,
      ]);
    });
  return { page, rename, walk };
});

onEachDatabase("The issue list's order", (it) => {
  it.effect("holds across pages, by last seen and by events in the range", () =>
    Effect.gen(function* () {
      const { walk } = yield* seeded(LOUDEST);
      const once = ["once loud", 1];
      const quiet = ["quiet", 1];
      const pair = [
        ["pair", 2],
        ["pair", 2],
      ];
      const loud = ["loud", 3];
      expect(yield* walk()).toEqual([once, quiet, ...pair, loud]);
      expect(
        yield* walk({ orderBy: "last_seen", orderDirection: "ASC" }),
      ).toEqual([loud, ...pair, quiet, once]);
      expect(yield* walk({ orderBy: "occurrences" })).toEqual([
        loud,
        ...pair,
        once,
        quiet,
      ]);
      expect(
        yield* walk({ orderBy: "occurrences", orderDirection: "ASC" }),
      ).toEqual([once, quiet, ...pair, loud]);
    }),
  );
});

onEachDatabase("The issue list's search", (it) => {
  it.effect("covers every page, in the order and status asked for", () =>
    Effect.gen(function* () {
      const { walk, rename } = yield* seeded([
        ...LOUDEST,
        ...thrown("Cart failed one", 1),
        ...thrown("cart FAILED two", 2, 3, 4),
        ...thrown("failed: cart three", 5, 6),
      ]);
      expect(yield* walk({ searchQuery: "CART failed" })).toEqual([
        ["Cart failed one", 1],
        ["cart FAILED two", 3],
        ["failed: cart three", 2],
      ]);
      expect(
        yield* walk({
          searchQuery: "cart",
          orderBy: "occurrences",
          status: "active",
        }),
      ).toEqual([
        ["cart FAILED two", 3],
        ["failed: cart three", 2],
        ["Cart failed one", 1],
      ]);
      expect(yield* walk({ searchQuery: "cart", status: "resolved" })).toEqual(
        [],
      );
      yield* rename("quiet", "\u00DCbersicht \u039F\u03A3");
      expect(yield* walk({ searchQuery: "übersicht ΟΣ" })).toEqual([
        ["quiet", 1],
      ]);
    }),
  );

  it.effect(
    "counts each person and session once per issue, and shows the newest event's library",
    () =>
      Effect.gen(function* () {
        const { page } = yield* seeded([
          ...seen("loud", 9, "ann", "old", "one"),
          ...seen("loud", 8, "ann", "old", "one"),
          ...seen("loud", 7, "ann", "old", "two"),
          ...seen("loud", 6, "bob", "old", "one"),
          ...seen("loud", 5, "bob", "old"),
          ...seen("loud", 4, "cat", "new"),
          ...seen("quiet", 3, "ann", "other", "one"),
          ...seen("quiet", 2, "bob", "other", "one"),
        ]);
        for (const [orderBy, order] of [
          ["last_seen", ["quiet", "loud"]],
          ["occurrences", ["loud", "quiet"]],
        ] as const) {
          const { results } = yield* page({ orderBy });
          expect(results.map((issue) => issue.description)).toEqual(order);
          expect(
            Object.fromEntries(
              results.map((issue) => [
                issue.description,
                [issue.library, issue.aggregations],
              ]),
            ),
          ).toEqual({
            loud: ["new", { occurrences: 6, users: 3, sessions: 2 }],
            quiet: ["other", { occurrences: 2, users: 2, sessions: 1 }],
          });
        }
      }),
  );

  it.effect("takes % and _ as they are, and finds an issue by its ID", () =>
    Effect.gen(function* () {
      const { walk, rename } = yield* seeded([
        ...thrown("quota at 100% now", 1),
        ...thrown("quota at 1000 now", 2),
        ...thrown("renamed", 3),
        ...thrown("also renamed", 4),
      ]);
      expect(yield* walk({ searchQuery: "100%" })).toEqual([
        ["quota at 100% now", 1],
      ]);
      yield* rename("renamed", "user_id is missing");
      const id = yield* rename("also renamed", "userXid is missing");
      expect(yield* walk({ searchQuery: "user_id" })).toEqual([["renamed", 1]]);
      expect(yield* walk({ searchQuery: id })).toEqual([["also renamed", 1]]);
    }),
  );
});
