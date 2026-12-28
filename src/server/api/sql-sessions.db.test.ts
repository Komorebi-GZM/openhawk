import { beforeAll, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import {
  adminLayer,
  SEED_TIMEOUT_MS,
  seedTwoProjects,
} from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { hawkqlSyntax, sample } from "../testing/sql-archive.ts";
import { refused, select, sinkLayer } from "./sql-db-fixtures.ts";

const SESSION = "0193f6d2-7c1e-7abc-8000-0000000000a1";

const inSession = {
  ...sample(1, 1),
  session_id: SESSION,
};

beforeAll(
  () => seedTwoProjects.pipe(Effect.provide(adminLayer)),
  SEED_TIMEOUT_MS,
);

layer(Layer.mergeAll(adminLayer, sinkLayer, testApp), {
  excludeTestServices: true,
})("POST /api/projects/{id}/query with joins", (it) => {
  it.effect("passes the project check on events joined to their sessions", () =>
    Effect.gen(function* test() {
      expect(
        (yield* select(
          "select session.session_id, session.$session_duration from events order by uuid",
          {
            records: [
              inSession,
              {
                ...inSession,
                uuid: "0193f6d2-7c1e-7000-8000-000000000002",
                timestamp: "2026-12-07T13:00:05.000Z",
              },
              sample(1, 3),
            ],
          },
        )).results,
      ).toEqual([
        [SESSION, 5],
        [SESSION, 5],
        ["", 0],
      ]);
    }),
  );

  it.effect(
    "answers 503 when a joined session holds rows of another project",
    () =>
      Effect.gen(function* test() {
        expect(
          yield* refused(
            { query: "select session.$session_duration from events" },
            {
              records: [inSession],
              transform: (sql) =>
                hawkqlSyntax(sql)
                  .replaceAll(`min("t2"."project_id") AS "_p0"`, `2 AS "_p0"`)
                  .replaceAll(`max("t2"."project_id") AS "_p1"`, `2 AS "_p1"`),
            },
          ),
        ).toMatchObject({ status: 503, code: "clickhouse_at_capacity" });
      }),
  );

  it.effect.each([
    ["select names.name, e.distinct_id", "", [["missing", ""]]],
    [
      "select names.name, countIf(e.distinct_id = 'user-1')",
      "group by names.name",
      [["missing", 0]],
    ],
  ] as const)(
    "keeps rows a LEFT JOIN finds no event for: %s",
    ([columns, grouping, rows]) =>
      Effect.gen(function* () {
        expect(
          (yield* select(
            `with names as (select 'missing' as name) ${columns} from names left join events as e on e.event = names.name ${grouping}`,
          )).results,
        ).toEqual(rows);
      }),
  );
});
