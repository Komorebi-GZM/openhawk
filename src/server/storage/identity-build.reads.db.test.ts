import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { LAKE_ANSWERS, SQL_ANSWERS } from "../api/lake-answers.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import {
  OLD,
  call,
  fence,
  inArchive,
  matchesOracle,
  publish,
  read,
  readThrough,
  record,
  requestText,
  reset,
  seedMerged,
  status,
  visible,
  withCatalog,
} from "../testing/identity-build-db.ts";
import {
  archiveQuery,
  basinErrors,
  issueArchive,
} from "../testing/issue-archive.ts";
import { query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { tableReferences } from "../testing/table-references.ts";
import { readEvents } from "./basin-reader.ts";
import { EventQuery } from "./event-query.ts";
import { identityState, joinable } from "./identity-log.ts";
import { personKeyEntries } from "./person-identity.ts";

const outcomeOf = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result)
    ? `${String(Reflect.get(new Object(result.failure), "status"))} ${String(Reflect.get(new Object(result.failure), "code"))}`
    : "served";

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "identity build",
  (it) => {
    it.effect(
      "serves every events reference from the published build when person_key does not fit inline",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* loadParser();
            yield* seedMerged(2100, 3);
            sentRows.push(
              record(1, "a3", OLD),
              record(2, "u3", OLD),
              record(3, "u4", OLD),
              record(4, "a4", OLD),
            );
            yield* publish(writer);
            expect(joinable(yield* identityState(1))).toBe(true);
            expect(yield* personKeyEntries(1)).toBeNull();
            const sql = yield* PgClient.PgClient;
            const self =
              "SELECT count(*) AS n FROM events a JOIN events b ON a.uuid = b.uuid";
            const shapes: Record<string, [string, number]> = {
              self: [self, 3],
              funnel: [
                "SELECT count(DISTINCT a.person_key) AS n FROM events a JOIN events b ON a.person_key = b.person_key",
                2,
              ],
              merged: [
                "SELECT count(*) AS n FROM events a JOIN events b ON a.person_key = b.person_key WHERE a.distinct_id = 'a4' AND b.distinct_id = 'u4'",
                1,
              ],
              cte: [
                "WITH e AS (SELECT uuid FROM events) SELECT count(*) AS n FROM e x JOIN e y ON x.uuid = y.uuid",
                3,
              ],
              subquery: [
                "SELECT count(*) AS n FROM events WHERE person_key IN (SELECT person_key FROM events WHERE distinct_id = 'u4')",
                2,
              ],
              union: [
                "SELECT count(DISTINCT k) AS n FROM (SELECT person_key AS k FROM events WHERE distinct_id = 'a4' UNION ALL SELECT person_key AS k FROM events WHERE distinct_id = 'u4') AS t",
                1,
              ],
            };
            for (const [label, [text, count]] of Object.entries(shapes)) {
              expect([label, tableReferences(text, "events")]).toEqual([
                label,
                2,
              ]);
              const base = issueArchive(sentRows);
              const bodies: string[] = [];
              const client = HttpClient.make((request) =>
                Effect.gen(function* forward() {
                  bodies.push(requestText(request));
                  return yield* base.client.execute(request);
                }),
              );
              const result = yield* readThrough(sql, client, base.lake, text);
              expect([
                label,
                outcomeOf(result),
                Result.isSuccess(result)
                  ? result.success.rows.map((row) => row["n"])
                  : undefined,
                bodies.length,
                bodies[0]?.includes("identity_proof"),
              ]).toEqual([label, "served", [count], 1, true]);
            }
            const daily = yield* call("/1/query/", {
              method: "POST",
              body: {
                query: {
                  kind: "HogQLQuery",
                  query:
                    "WITH daily AS (SELECT uuid FROM events) SELECT count() AS n FROM daily d",
                },
              },
            });
            expect([daily.status, daily.body]).toEqual([
              200,
              expect.objectContaining({ results: [[3]] }),
            ]);
            const api = yield* call("/1/query/", {
              method: "POST",
              body: {
                query: {
                  kind: "HogQLQuery",
                  query:
                    "SELECT count() AS n FROM events a JOIN events b ON a.person_id = b.person_id",
                },
              },
            });
            expect([api.status, api.body]).toEqual([
              200,
              expect.objectContaining({ results: [[5]] }),
            ]);
            basinErrors.splice(0);
            expect(yield* status(self)).toBe(200);
            const heavy =
              "SELECT count(*) OVER () AS n, min(a.event) OVER (PARTITION BY a.uuid) AS x, max(b.event) OVER (PARTITION BY b.uuid) AS y FROM events a JOIN events b ON a.uuid = b.uuid JOIN events c ON c.uuid = a.uuid";
            const refused = yield* status(heavy);
            expect([refused, basinErrors]).toEqual([400, [40_015]]);
            const one = yield* read("SELECT count(*) AS total FROM events");
            expect(one.rows).toEqual([{ total: 3 }]);
            yield* query(
              "update projects set deleting_at = now() where id = 1",
            );
            const deleting = yield* inArchive(
              Effect.result(
                readEvents(1, self).pipe(Effect.catchTags(LAKE_ANSWERS)),
              ),
            );
            expect(
              Result.isFailure(deleting) &&
                Reflect.get(deleting.failure, "status"),
            ).toBe(503);
          }),
        ),
      240_000,
    );

    it.effect(
      "recognizes Basin's scan-budget refusal by its code 40015, else by 422 and its message",
      () =>
        Effect.gen(function* test() {
          const sql = yield* PgClient.PgClient;
          const base = issueArchive(sentRows);
          const envelopes = {
            "code alone": { status: 400, code: 40_015, message: "refused" },
            "message alone": {
              status: 422,
              code: undefined,
              message:
                "scan budget exceeded: scanning too much data for 4 unbounded window operators.",
            },
            both: {
              status: 422,
              code: 40_015,
              message:
                "scan budget exceeded: scanning too much data for 4 unbounded window operators.",
            },
            neither: { status: 400, code: 40_003, message: "invalid SQL" },
            "422, other": {
              status: 422,
              code: 40_001,
              message: "too many requests",
            },
            unprocessable: {
              status: 422,
              code: 60_104,
              message: "Unprocessable Entity",
            },
          };
          const outcomes: Record<string, unknown> = {};
          for (const [label, envelope] of Object.entries(envelopes)) {
            const client = HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    {
                      success: false,
                      errors: [
                        envelope.code === undefined
                          ? { message: envelope.message }
                          : { code: envelope.code, message: envelope.message },
                      ],
                    },
                    { status: envelope.status },
                  ),
                ),
              ),
            );
            const readWith = (answers: typeof LAKE_ANSWERS) =>
              readThrough(
                sql,
                client,
                base.lake,
                "SELECT count(*) AS n FROM events",
                answers,
              );
            const user = outcomeOf(yield* readWith(SQL_ANSWERS));
            const internal = outcomeOf(yield* readWith(LAKE_ANSWERS));
            outcomes[label] = { user, internal };
          }
          expect(outcomes).toEqual({
            "code alone": {
              user: "400 query_unsupported",
              internal: "400 too_much_data",
            },
            "message alone": {
              user: "400 query_unsupported",
              internal: "400 too_much_data",
            },
            both: {
              user: "400 query_unsupported",
              internal: "400 too_much_data",
            },
            neither: {
              user: "503 clickhouse_at_capacity",
              internal: "503 clickhouse_at_capacity",
            },
            "422, other": {
              user: "503 clickhouse_at_capacity",
              internal: "503 clickhouse_at_capacity",
            },
            unprocessable: {
              user: "503 clickhouse_at_capacity",
              internal: "503 read_unprocessable",
            },
          });
        }),
      60_000,
    );

    it.effect(
      "reads a joined query with one Basin statement, no separate probe",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(300, 3);
            sentRows.push(record(1, "a3", OLD), record(2, "u3", OLD));
            yield* publish(writer);
            const base = issueArchive(sentRows);
            const bodies: string[] = [];
            const client = HttpClient.make((request) =>
              Effect.gen(function* forward() {
                bodies.push(requestText(request));
                return yield* base.client.execute(request);
              }),
            );
            const result = yield* Effect.provideService(
              readEvents(1, "SELECT uuid FROM events ORDER BY uuid"),
              EventQuery,
              archiveQuery({ lake: base.lake, client }),
            );
            expect(result.rows.map((row) => String(row["uuid"]))).toEqual([
              record(2, "u3", OLD).uuid,
            ]);
            expect(bodies).toHaveLength(1);
            expect(bodies[0]).toContain("identity_proof");
          }),
        ),
      120_000,
    );

    it.effect(
      "runs a query again when an erasure commits during it, and hides the erased events",
      () =>
        withCatalog((_catalog, writer) =>
          Effect.gen(function* test() {
            yield* seedMerged(300);
            sentRows.push(record(1, "a1", OLD), record(2, "u1", OLD));
            yield* publish(writer);
            const sql = yield* PgClient.PgClient;
            const base = issueArchive(sentRows);
            let armed = true;
            const client = HttpClient.make((request) =>
              Effect.gen(function* forward() {
                const body = requestText(request);
                if (armed && body.includes("receipt_rank")) {
                  armed = false;
                  yield* fence("a1").pipe(
                    Effect.provideService(PgClient.PgClient, sql),
                    Effect.orDie,
                  );
                }
                return yield* base.client.execute(request);
              }),
            );
            const racing = yield* readThrough(
              sql,
              client,
              base.lake,
              "SELECT uuid FROM events ORDER BY uuid",
            );
            expect(armed).toBe(false);
            expect(
              Result.isSuccess(racing) &&
                racing.success.rows.map((row) => row["uuid"]),
            ).toEqual([record(2, "u1", OLD).uuid]);
            expect(yield* visible).toEqual([record(2, "u1", OLD).uuid]);
            yield* matchesOracle;
          }),
        ),
      120_000,
    );
  },
);
