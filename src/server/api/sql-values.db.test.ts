import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { freshQueryCache } from "../hawkql/execute.ts";
import {
  adminLayer,
  adminQuery,
  seedTwoProjects,
} from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { sample } from "../testing/sql-archive.ts";
import {
  call,
  decodeResult,
  refused,
  select,
  sinkLayer,
} from "./sql-db-fixtures.ts";

const recordsOf = (all: readonly object[]) =>
  all.map((properties, index) =>
    Object.assign(sample(1, index + 1), {
      properties: JSON.stringify(properties),
    }),
  );

layer(Layer.mergeAll(adminLayer, sinkLayer, testApp), {
  excludeTestServices: true,
})("values in POST /api/projects/{id}/query", (it) => {
  it.effect("fills {name} as text and caches each value apart", () =>
    Effect.gen(function* test() {
      yield* seedTwoProjects;
      const queryCache = freshQueryCache();
      const query = "select event from events where event = {name}";
      const rowsFor = (name: string) =>
        Effect.map(
          call({ query, values: { name } }, { queryCache }),
          ({ body }) => decodeResult(body).results,
        );
      expect(yield* rowsFor("event-p1")).toEqual([["event-p1"]]);
      expect(yield* rowsFor("event-p2")).toEqual([]);
      expect(yield* rowsFor("x' or 'a' = 'a")).toEqual([]);
      expect(yield* refused({ query })).toMatchObject({
        status: 400,
        code: "unsupported_syntax",
        detail:
          "{name} has no value. Send it in the query's values. (line 1, column 40)",
      });
    }),
  );

  it.effect("caches the same SQL apart when its columns have other names", () =>
    Effect.gen(function* test() {
      yield* seedTwoProjects;
      const queryCache = freshQueryCache();
      for (const column of ["count()", "count(*)"]) {
        const { columns } = yield* select(`select ${column} from events`, {
          queryCache,
        });
        expect(columns).toEqual([column]);
      }
    }),
  );

  it.effect(
    "sorts and adds up a property that a project sends as a number",
    () =>
      Effect.gen(function* test() {
        yield* seedTwoProjects;
        const records = [9, 10, 100].map((price, index) =>
          Object.assign(sample(1, index + 1), {
            properties: JSON.stringify({ price }),
          }),
        );
        const query =
          "select properties.price from events order by properties.price desc";
        const totals =
          "select max(properties.price), sum(properties.price) from events";
        const inOrder = Effect.map(select(query, { records }), ({ results }) =>
          results.flat(),
        );
        yield* adminQuery(
          "insert into property_types (project_id, name, type, first_received_at) values (2, 'price', 'Numeric', '2026-12-07T12:00:00.000Z')",
        );
        expect(yield* inOrder).toEqual(["9", "100", "10"]);
        yield* adminQuery(
          "insert into property_types (project_id, name, type, first_received_at) values (1, 'price', 'Numeric', '2026-12-07T12:00:00.000Z')",
        );
        expect(yield* inOrder).toEqual([100, 10, 9]);
        expect((yield* select(totals, { records })).results).toEqual([
          [100, 119],
        ]);
        const named = { records, configured: true };
        expect(
          (yield* call(
            {
              query:
                "select max(properties[{name}]) from events where properties.price > {least}",
              values: { name: "price", least: 9 },
            },
            named,
          )).body,
        ).toMatchObject({ results: [[100]] });
      }),
  );

  it.effect("reads and sorts a property that a project sends as dates", () =>
    Effect.gen(function* test() {
      yield* seedTwoProjects;
      const records = ["12/15/2026", "2026-12-14T10:20:30Z", "soon"].map(
        (due, index) =>
          Object.assign(sample(1, index + 1), {
            properties: JSON.stringify({ due }),
          }),
      );
      const query = "select properties.due as due from events order by due";
      expect((yield* select(query, { records })).types).toEqual([
        ["due", "Nullable(String)"],
      ]);
      yield* adminQuery(
        "insert into property_types (project_id, name, type, first_received_at) values (1, 'due', 'DateTime', '2026-12-07T12:00:00.000Z')",
      );
      for (const text of [query, `${query} limit 20000`]) {
        const { results, types } = yield* select(text, { records });
        expect(results).toEqual([
          ["2026-12-14T10:20:30Z"],
          ["2026-12-15T00:00:00Z"],
          [null],
        ]);
        expect(types).toEqual([["due", "Nullable(DateTime64(6, 'UTC'))"]]);
      }
    }),
  );

  it.effect("gives an event's properties past 10,000 rows as below", () =>
    Effect.gen(function* test() {
      yield* seedTwoProjects;
      const sent = [
        { plan: "pro", price: 9.5, big: 12_345_678_901, none: null, on: true },
        { deep: { list: [1, "two", { three: null }], text: 'a "b", c:~' } },
        {},
      ];
      for (const query of [
        "select properties, uuid from events order by uuid",
        "select event, properties, timestamp from events order by properties",
      ]) {
        const [short, long] = yield* Effect.forEach(
          ["", " limit 20000"],
          (limit) => select(`${query}${limit}`, { records: recordsOf(sent) }),
        );
        expect(short?.results).toHaveLength(3);
        expect(long?.results).toEqual(short?.results);
        expect(long?.types).toEqual(short?.types);
      }
      const large = recordsOf(
        Array.from({ length: 1700 }, () => ({ text: "x".repeat(10_000) })),
      );
      expect(
        yield* refused(
          { query: "select properties from events limit 20000" },
          { records: large },
        ),
      ).toMatchObject({ status: 422, code: "result_too_large" });
    }),
  );
});
