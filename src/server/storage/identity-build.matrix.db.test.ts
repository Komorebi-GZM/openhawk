import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Result, Schema } from "effect";
import { HttpClient } from "effect/http";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { SQL_ANSWERS } from "../api/lake-answers.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { r2SqlScanBudget, scanBudget } from "../testing/basin-scan-budget.ts";
import {
  OLD,
  call,
  publish,
  readThrough,
  record,
  requestText,
  reset,
  seedMerged,
  status,
  visible,
  withCatalog,
  write,
} from "../testing/identity-build-db.ts";
import { standInCast, visibleBuildRows } from "../testing/identity-build.ts";
import { basinErrors, issueArchive } from "../testing/issue-archive.ts";
import { event, query } from "../testing/persons-fixture.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { identityState } from "./identity-log.ts";

const decodeBody = Schema.decodeUnknownSync(
  Schema.Struct({ query: Schema.optional(Schema.String) }),
);
const overBudget = (body: string) => {
  const statement = decodeBody(JSON.parse(body)).query ?? "";
  return r2SqlScanBudget(statement) !== undefined;
};

const MODES = (["joined", "routed"] as const).flatMap((each) =>
  [0, 3].map((count) => [each, count] as const),
);
const brokenBuilds = (mode: (typeof MODES)[number][0], batches: number) =>
  withCatalog((_catalog, writer) =>
    Effect.gen(function* test() {
      yield* loadParser();
      scanBudget.enforce = true;
      scanBudget.countRunning = true;
      yield* seedMerged(300, 3);
      sentRows.push(
        record(1, "a3", OLD),
        record(2, "u3", OLD),
        record(3, "a1", OLD),
      );
      yield* publish(writer);
      const late: string[] = [];
      for (let batch = 1; batch <= batches; batch += 1) {
        const merge = event("$identify", "u3", {
          $anon_distinct_id: `late${batch}`,
        });
        late.push(merge.uuid);
        yield* write([merge]);
        yield* publish(writer);
      }
      expect((yield* identityState(1))?.build?.batch).toBe(batches);
      const sql = yield* PgClient.PgClient;
      const hidden = record(1, "a3", OLD).uuid;
      expect(yield* visible).toEqual([
        record(2, "u3", OLD).uuid,
        record(3, "a1", OLD).uuid,
        ...late,
      ]);
      const saved = [...visibleBuildRows];
      const snapshots = {
        missing: () => [],
        partial: () => saved.filter((row) => row.distinct_id !== "a3"),
        "sentinel only": () => saved.filter((row) => row.distinct_id === null),
        "without sentinel": () =>
          saved.filter((row) => row.distinct_id !== null),
        "duplicate sentinel": () => [
          ...saved,
          ...saved.filter((row) => row.distinct_id === null),
        ],
        "base only": () => saved.filter((row) => row.batch === 0),
        "delta only": () => saved.filter((row) => row.batch > 0),
        "delta partial": () =>
          saved.filter((row) => row.distinct_id !== `late${batches}`),
        "base sentinel twice": () => [
          ...saved,
          ...saved.filter((row) => row.distinct_id === null && row.batch === 0),
        ],
      };
      const healthyBuild = (rows: readonly (typeof saved)[number][]) =>
        rows.length === saved.length &&
        rows.every((row, index) => row === saved[index]);
      const shapes = {
        rows: "SELECT uuid FROM events ORDER BY uuid",
        empty: "SELECT uuid FROM events WHERE event = 'no such event'",
        count: "SELECT count(*) AS n FROM events",
        approx_distinct: "SELECT approx_distinct(person_key) AS n FROM events",
        "2-table":
          "SELECT count(*) AS n FROM events a JOIN events b ON a.uuid = b.uuid",
        "3-table":
          "SELECT count(*) AS n FROM events a JOIN events b ON a.uuid = b.uuid JOIN events c ON c.uuid = a.uuid",
        nested:
          "WITH daily AS (SELECT uuid FROM events) SELECT count(*) AS n FROM daily d WHERE EXISTS (WITH daily AS (SELECT 1 AS n) SELECT 1 FROM daily)",
      };
      const run = (
        text: string,
        client: HttpClient.HttpClient,
        lakeOf: ReturnType<typeof issueArchive>["lake"],
      ) => readThrough(sql, client, lakeOf, text, SQL_ANSWERS);
      const healthy: Record<string, unknown> = {};
      for (const [shape, text] of Object.entries(shapes)) {
        const base = issueArchive(sentRows);
        basinErrors.splice(0);
        const seen = { refused: false };
        const capture = HttpClient.make((request) => {
          const body = requestText(request);
          seen.refused ||= body.includes("receipt_rank") && overBudget(body);
          return base.client.execute(request);
        });
        const result = yield* run(text, capture, base.lake);
        if (seen.refused) {
          expect([shape, basinErrors]).toEqual([shape, [40_015]]);
          expect([
            shape,
            Result.isFailure(result) && Reflect.get(result.failure, "status"),
            Result.isFailure(result) && Reflect.get(result.failure, "code"),
          ]).toEqual([shape, 400, "query_unsupported"]);
        } else {
          expect([shape, basinErrors, Result.isSuccess(result)]).toEqual([
            shape,
            [],
            true,
          ]);
          healthy[shape] = Result.isSuccess(result)
            ? result.success.rows
            : undefined;
        }
      }
      const cases = Object.entries(snapshots).flatMap(([label, snapshot]) =>
        Object.entries(shapes).flatMap(([shape, text]) =>
          [true, false].map((raises) => ({
            label,
            snapshot,
            shape,
            text,
            raises,
          })),
        ),
      );
      for (const { label, snapshot, shape, text, raises } of cases) {
        standInCast.raises = raises;
        const base = issueArchive(sentRows);
        basinErrors.splice(0);
        let swapped = 0;
        let joined = 0;
        const seen = { refused: false };
        const client = HttpClient.make((request) =>
          Effect.gen(function* forward() {
            const body = requestText(request);
            if (!body.includes("receipt_rank")) {
              return yield* base.client.execute(request);
            }
            swapped += 1;
            joined += body.includes("identity_proof") ? 1 : 0;
            seen.refused ||= overBudget(body);
            visibleBuildRows.splice(0, Infinity, ...snapshot());
            return yield* base.client
              .execute(request)
              .pipe(
                Effect.ensuring(
                  Effect.sync(() =>
                    visibleBuildRows.splice(0, Infinity, ...saved),
                  ),
                ),
              );
          }),
        );
        const result = yield* run(text, client, base.lake);
        standInCast.raises = true;
        const at = [mode, label, shape, raises];
        const intact = healthyBuild(snapshot());
        expect([...at, swapped]).toEqual([...at, 1]);
        expect(JSON.stringify([...at, result])).not.toContain(hidden);
        const outcome = Result.isFailure(result)
          ? [
              Reflect.get(result.failure, "status"),
              Reflect.get(result.failure, "code"),
            ]
          : ["served"];
        if (seen.refused) {
          expect([...at, joined, basinErrors, outcome]).toEqual([
            ...at,
            1,
            [40_015],
            [400, "query_unsupported"],
          ]);
        } else if (intact) {
          expect([
            ...at,
            joined,
            basinErrors,
            Result.isSuccess(result) && result.success.rows,
          ]).toEqual([...at, 1, [], healthy[shape]]);
        } else if (raises && shape !== "empty") {
          expect([...at, joined, basinErrors, outcome]).toEqual([
            ...at,
            1,
            [40_004],
            [503, "clickhouse_at_capacity"],
          ]);
        } else {
          expect([...at, joined, basinErrors]).toEqual([...at, 1, []]);
          if (
            (shape === "rows" || shape === "empty") &&
            Result.isSuccess(result)
          ) {
            expect([...at, result.success.rows]).toEqual([...at, []]);
          }
        }
      }
      for (const column of batches === 0
        ? ["build_checksum"]
        : ["build_base_checksum", "build_checksum"]) {
        yield* query(
          `update basin_identity_state set ${column} = ${column} - 1 where project_id = 1`,
        );
        basinErrors.splice(0);
        const off = yield* status("SELECT count(*) AS n FROM events");
        yield* query(
          `update basin_identity_state set ${column} = ${column} + 1 where project_id = 1`,
        );
        expect([mode, column, off, basinErrors]).toEqual([
          mode,
          column,
          503,
          [40_004],
        ]);
      }
      if (mode === "routed") {
        const api = yield* call("/1/query/", {
          method: "POST",
          body: { query: { kind: "HogQLQuery", query: shapes["2-table"] } },
        });
        expect([api.status, api.body]).toEqual([
          200,
          expect.objectContaining({ results: [[2 + batches]] }),
        ]);
      }
      expect(yield* visible).toEqual([
        record(2, "u3", OLD).uuid,
        record(3, "a1", OLD).uuid,
        ...late,
      ]);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          scanBudget.enforce = true;
          scanBudget.countRunning = true;
          standInCast.raises = true;
        }),
      ),
    ),
  );

beforeEach(() => reset.pipe(Effect.provide(adminLayer)));

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "identity build",
  (it) => {
    for (const [mode, batches] of MODES) {
      it.effect(
        `fails closed in the events statement itself for every result shape (${mode}, batch ${batches})`,
        () => brokenBuilds(mode, batches),
        120_000,
      );
    }
  },
);
