import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  ask,
  panel,
  seedDashboards,
  theDashboard,
} from "../server/testing/dashboard-routes.ts";
import { INSIGHT_WRITE_KEY } from "../server/testing/dashboards.ts";
import { onEachDatabase } from "../server/testing/databases.ts";

const decodeList = Schema.decodeUnknownSync(
  Schema.Struct({
    count: Schema.Finite,
    next: Schema.NullOr(Schema.String),
    previous: Schema.NullOr(Schema.String),
    results: Schema.Array(
      Schema.Struct({
        id: Schema.Finite,
        name: Schema.String,
        search_match_type: Schema.NullOr(Schema.String),
      }),
    ),
  }),
);

interface NewInsight {
  readonly name: string;
  readonly description?: string;
  readonly dashboards?: readonly number[];
}

const save = (insights: readonly NewInsight[]) =>
  Effect.forEach(insights, (body) =>
    Effect.map(
      ask("insights/", {
        key: INSIGHT_WRITE_KEY,
        method: "POST",
        body: { query: panel("select 1"), ...body },
      }),
      ({ status }) => {
        expect(status).toBe(201);
      },
    ),
  );

const named = (names: readonly string[]) => names.map((name) => ({ name }));

const search = (term: string, rest = "") =>
  Effect.map(
    ask(`insights/?search=${encodeURIComponent(term)}${rest}`),
    ({ status, body }) => {
      expect(status, JSON.stringify(body)).toBe(200);
      return decodeList(body);
    },
  );

const namesOf = ({ results }: ReturnType<typeof decodeList>) =>
  results.map(({ name }) => name);

const linked = (link: string | null) => {
  const { pathname, searchParams } = new URL(link ?? "");
  return { pathname, ...Object.fromEntries(searchParams) };
};

onEachDatabase("Insight search", (it) => {
  it.effect.each([
    {
      insights: [
        "Ad Sales",
        "Email Sales",
        "Sales",
        "Sales Funnel",
        "Weekly Sales",
        "Unrelated",
      ],
      term: "Sales",
      first: "Sales",
      count: 5,
      type: "exact",
    },
    {
      insights: ["Dashboard overview", "Unrelated"],
      term: "dahsboard",
      first: "Dashboard overview",
      count: 1,
      type: "similar",
    },
    {
      insights: ["Marketing funnel", "Engineering metrics"],
      term: "Marke",
      first: "Marketing funnel",
      count: 1,
      type: "exact",
    },
    {
      insights: ["Revenue by region", "Engineering metrics"],
      term: "revenue",
      first: "Revenue by region",
      count: 1,
      type: "exact",
    },
    {
      insights: ["Revenue by region", "Engineering metrics"],
      term: "REVENUE",
      first: "Revenue by region",
      count: 1,
      type: "exact",
    },
    {
      insights: ["experimentation overview", "Totally unrelated"],
      term: "ment",
      first: "experimentation overview",
      count: 1,
      type: "exact",
    },
    {
      insights: ["100% done", "100 done"],
      term: "0%",
      first: "100% done",
      count: 1,
      type: "exact",
    },
  ])(
    "finds $first for $term, as PostHog does",
    ({ insights, term, first, count, type }) =>
      Effect.gen(function* test() {
        yield* seedDashboards;
        yield* save(named(insights));
        const found = yield* search(term);
        expect(found.count).toBe(count);
        expect(found.results).toHaveLength(count);
        expect(found.results[0]).toMatchObject({
          name: first,
          search_match_type: type,
        });
      }),
  );

  it.effect("doesn't match three short words that share few letters", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      yield* save(named(["iOS and US and Windows"]));
      expect((yield* search("pos us web")).count).toBe(0);
    }),
  );

  it.effect("ranks a name above a description", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      yield* save([
        { name: "Q4 review", description: "Quarterly revenue breakdown" },
        { name: "revenue" },
        { name: "Unrelated" },
      ]);
      expect(namesOf(yield* search("revenue"))).toEqual([
        "revenue",
        "Q4 review",
      ]);
    }),
  );

  it.effect("leaves out similar names when a name has the exact word", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      yield* save(
        named([
          "dashboard overview",
          "sales dashboard",
          "dahsboard metrics",
          "Engineering metrics",
        ]),
      );
      const found = yield* search("dashboard");
      expect(namesOf(found).toSorted()).toEqual([
        "dashboard overview",
        "sales dashboard",
      ]);
      expect(found.count).toBe(2);
    }),
  );

  it.effect("pages through the matches only", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const signups = ["Signups a", "Signups b", "Signups c", "Signups d"];
      yield* save(named([...signups, "Unrelated"]));
      const first = yield* search("signups", "&limit=3");
      expect(first).toMatchObject({ count: 4, previous: null });
      const pathname = "/api/projects/1/insights/";
      const page = { pathname, search: "signups", limit: "3" };
      expect(linked(first.next)).toEqual({ ...page, offset: "3" });
      const second = yield* search("signups", "&limit=3&offset=3");
      expect(second).toMatchObject({ count: 4, next: null });
      expect([...namesOf(first), ...namesOf(second)]).toEqual(signups);
      expect(linked(second.previous)).toEqual({ ...page, offset: "0" });
      expect(yield* search("signups", "&offset=9")).toMatchObject({
        count: 4,
        results: [],
      });
    }),
  );

  it.effect("searches inside the other filters", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const { id } = yield* theDashboard;
      yield* save([
        { name: "Reveneu trends", dashboards: [id] },
        { name: "Revenue overview" },
      ]);
      expect(namesOf(yield* search("revenue"))).toEqual(["Revenue overview"]);
      const placed = yield* search("revenue", `&dashboards=[${id}]`);
      expect(placed.count).toBe(1);
      expect(placed.results).toMatchObject([
        { name: "Reveneu trends", search_match_type: "similar" },
      ]);
      const gone = placed.results[0]?.id;
      yield* ask(`insights/${gone}/`, {
        key: INSIGHT_WRITE_KEY,
        method: "PATCH",
        body: { deleted: true },
      });
      expect(yield* search("revenue", `&dashboards=[${id}]`)).toMatchObject({
        count: 0,
        results: [],
      });
      expect(
        (yield* ask("insights/?search=revenue", { project: 2 })).body,
      ).toMatchObject({ count: 0, results: [] });
    }),
  );

  it.effect.each(["", "   ", "\0\0\0"])("lists everything for %j", (term) =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      yield* save(named(["Alpha"]));
      const all = yield* search(term);
      expect(all.count).toBe(4);
      expect(all.results).toHaveLength(4);
      expect(all.results.map((row) => row.search_match_type)).toEqual([
        null,
        null,
        null,
        null,
      ]);
    }),
  );

  it.effect("takes symbols, and at most 200 characters", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      for (const term of ["&|!", "'; DROP TABLE--", "a".repeat(200)]) {
        expect((yield* search(term)).count).toBe(0);
      }
      expect(yield* ask(`insights/?search=${"a".repeat(201)}`)).toMatchObject({
        status: 400,
        body: {
          type: "validation_error",
          attr: "search",
          detail: "Search query must be 200 characters or fewer.",
        },
      });
    }),
  );
});
