import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { serve, testApp } from "../testing/app.ts";
import { resetSentRows, sentRows } from "../testing/projected-stream.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const capture = (distinctId: string) =>
  serve(
    new Request("https://openhawk.test/i/v0/e/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: "signed_up",
        properties: { token: "phc_test", distinct_id: distinctId },
      }),
    }),
    { database: adminLayer },
  ).pipe(Effect.map((response) => response.status));

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate basin_receipts, basin_retention, person_distinct_ids, persons, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "distinct ids with control characters",
  (it) => {
    it.effect(
      "keeps ids that differ only in a C1 character as two people",
      () =>
        Effect.gen(function* test() {
          expect([
            yield* capture("u\u0085"),
            yield* capture("u\u0086"),
          ]).toEqual([200, 200]);
          expect(sentRows.map((row) => row.distinct_id)).toEqual([
            "u\u0085",
            "u\u0086",
          ]);
          expect(
            yield* query(
              "select count(distinct distinct_id)::int as ids, count(distinct person_id)::int as people from person_distinct_ids",
            ),
          ).toEqual([{ ids: 2, people: 2 }]);
        }),
    );
  },
);
