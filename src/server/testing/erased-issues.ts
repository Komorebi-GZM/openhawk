import { PgClient } from "@effect/sql-pg";
import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { sqlString } from "../../cloud/lake/lake-sql.ts";
import { readEvents } from "../storage/basin-reader.ts";
import { withIssueArchive } from "./issue-archive.ts";
import { call, count, query } from "./persons-fixture.ts";
import { sentRows, sentProperties } from "./projected-stream.ts";

export const countVisible = (...ids: string[]) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    const where =
      ids.length === 0
        ? ""
        : ` WHERE distinct_id IN (${ids.map((id) => sqlString(id)).join(",")})`;
    const { rows } = yield* withIssueArchive(
      readEvents(1, `SELECT count(*) AS n FROM events${where}`).pipe(
        Effect.provideService(PgClient.PgClient, sql),
        Effect.orDie,
      ),
    );
    return Number(rows[0]?.["n"]);
  });
export const visibleIssues = Effect.gen(function* () {
  const response = yield* withIssueArchive(
    call("/1/error_tracking/query/issues/", {
      method: "POST",
      body: {
        status: "all",
        orderBy: "last_seen",
        dateRange: { date_from: "2026-12-01" },
        limit: 100,
      },
    }),
  );
  expect(response.status).toBe(200);
  const parsed = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.NullOr(Schema.String),
          description: Schema.NullOr(Schema.String),
          aggregations: Schema.Struct({ occurrences: Schema.Finite }),
          first_seen: Schema.String,
        }),
      ),
    }),
  )(response.body);
  expect(
    yield* count(
      "error_issues where (not name_edited and name is not null) or (not description_edited and description is not null)",
    ),
  ).toBe(0);
  return parsed.results.map(({ aggregations, ...issue }) =>
    Object.assign(issue, aggregations),
  );
});

export const fixtureIds = Effect.gen(function* () {
  const issues = yield* query<{ id: string; fingerprint: string }>(
    "select id::text as id,fingerprint from error_issues where project_id=1",
  );
  const map = new Map<string, string>();
  for (const issue of issues) {
    const record = sentRows.find(
      (row) => row.project_id === 1 && row.fingerprint === issue.fingerprint,
    );
    if (!record) {
      throw new Error("Missing issue source");
    }
    const fixture = sentProperties(record.properties)["fixture"];
    if (typeof fixture !== "string") {
      throw new Error("Missing fixture name");
    }
    map.set(issue.id, fixture);
  }
  return map;
});
export const idOf = (name: string) =>
  Effect.map(
    fixtureIds,
    (ids) => [...ids].find(([, value]) => value === name)?.[0] ?? "",
  );
