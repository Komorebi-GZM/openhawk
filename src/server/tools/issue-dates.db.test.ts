import { expect } from "@effect/vitest";
import { everyApp } from "@every-app/sdk/server";
import { callTool } from "@every-app/sdk/testing";
import { ConfigProvider, Context, Effect, Result, Schema } from "effect";

import { freshQueryCache, QueryCache } from "../hawkql/execute.ts";
import { Database } from "../http/request-services.ts";
import { TokenCache } from "../ingest/token-authority.ts";
import { EventQuery } from "../storage/event-query.ts";
import { bucketReplayStore, ReplayStore } from "../storage/replay-store.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase, TestDatabase } from "../testing/databases.ts";
import { dataFusionForSqlite } from "../testing/datafusion-sqlite.ts";
import { archiveQuery, issueArchive } from "../testing/issue-archive.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { addProject } from "../testing/projects.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { makeTools } from "./index.ts";

const TOKEN = "phc_a";
const KEY = "phx_issue_dates";
const DAY_MS = 86_400_000;

const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY_MS).toISOString();
const dayAgo = (days: number) => daysAgo(days).slice(0, 10);

const Issues = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      aggregations: Schema.Struct({ occurrences: Schema.Finite }),
    }),
  ),
});
const Issue = Schema.Struct({
  impact: Schema.Struct({ occurrences: Schema.optionalKey(Schema.Finite) }),
  function: Schema.optionalKey(Schema.String),
  top_in_app_frame: Schema.optionalKey(
    Schema.Struct({ function: Schema.String }),
  ),
});
const Sampled = Schema.Struct({
  results: Schema.Array(Schema.Struct({ distinct_id: Schema.String })),
});

type DateRange = Readonly<Record<string, string>>;

const seeded = Effect.fn("seeded")(function* seeded(
  thrown: Readonly<Record<string, string>>,
) {
  yield* addProject(TOKEN, { settings: { timezone: "America/New_York" } });
  yield* addKey(KEY);
  const replays = bucketReplayStore(memoryBucket());
  const api = yield* foldedApi(replays);
  const headers = {
    authorization: `Bearer ${KEY}`,
    "content-type": "application/json",
  };
  const post = (path: string, body: unknown) =>
    api.call(path, { method: "POST", headers, body: JSON.stringify(body) });
  yield* post("/batch/", {
    api_key: TOKEN,
    batch: Object.entries(thrown).map(([distinct_id, timestamp]) => ({
      event: "$exception",
      distinct_id,
      timestamp,
      properties: {
        $exception_list: [
          {
            type: "Error",
            value: "boom",
            stacktrace: {
              type: "raw",
              frames: [
                {
                  platform: "web:javascript",
                  filename: "app.js",
                  function: distinct_id,
                  in_app: true,
                },
              ],
            },
          },
        ],
        $exception_fingerprint: "boom",
      },
    })),
  });
  yield* api.fold;
  const { layer } = yield* TestDatabase;
  const tools = makeTools(() =>
    Context.make(Database, Result.succeed(layer)).pipe(
      Context.add(
        EventQuery,
        archiveQuery(
          issueArchive(sentRows, (sql) =>
            dataFusionForSqlite(hawkqlSyntax(sql)),
          ),
        ),
      ),
      Context.add(ReplayStore, replays),
      Context.add(TokenCache, freshTokens()),
      Context.add(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({}),
      ),
      Context.add(QueryCache, freshQueryCache()),
    ),
  );
  const worker = everyApp(() => new Response(null, { status: 404 }), { tools });
  const tool = (name: string, args: Readonly<Record<string, unknown>>) =>
    Effect.promise(() =>
      callTool(
        worker,
        name,
        { project_id: 1, ...args },
        { user: { orgRole: "owner" } },
      ),
    ).pipe(
      Effect.map((response): unknown => {
        if ("error" in response) {
          throw new Error(response.error.message);
        }
        const text = String(response.result.content[0]?.["text"]);
        expect(response.result.isError === true, text).toBe(false);
        return JSON.parse(text);
      }),
    );
  const occurrences = (body: unknown) =>
    Schema.decodeUnknownSync(Issues)(body).results.reduce(
      (sum, { aggregations }) => sum + aggregations.occurrences,
      0,
    );
  const everything = yield* tool("query_error_tracking_issues_list", {
    dateRange: { date_from: "all" },
  });
  expect(occurrences(everything)).toBe(Object.keys(thrown).length);
  const issueId = Schema.decodeUnknownSync(Issues)(everything).results[0]?.id;
  const detail = (dateRange: DateRange) =>
    Effect.map(
      tool("query_error_tracking_issue", { issueId, dateRange }),
      Schema.decodeUnknownSync(Issue),
    );
  return {
    detail,
    counted: (dateRange: DateRange) =>
      Effect.gen(function* () {
        const { impact } = yield* detail(dateRange);
        const { body } = yield* post(
          "/api/projects/1/error_tracking/query/issues/",
          { dateRange },
        );
        return {
          list: occurrences(
            yield* tool("query_error_tracking_issues_list", { dateRange }),
          ),
          issue: impact.occurrences ?? 0,
          route: occurrences(body),
        };
      }),
    sampled: (dateRange: DateRange) =>
      Effect.map(
        tool("query_error_tracking_issue_events", {
          issueId,
          dateRange,
          limit: 20,
        }),
        (body) =>
          Schema.decodeUnknownSync(Sampled)(body).results.map(
            (event) => event.distinct_id,
          ),
      ),
  };
});

onEachDatabase("the end of an error tracking date range", (it) => {
  it.effect(
    "is in the past for an issue's events when relative, and ahead for its counts",
    () =>
      Effect.gen(function* test() {
        const { counted, sampled } = yield* seeded({
          before: daysAgo(10),
          since: daysAgo(3),
        });
        const weekBefore = { date_from: "-14d", date_to: "-7d" };
        expect(yield* sampled(weekBefore)).toEqual(["before"]);
        expect(yield* counted(weekBefore)).toEqual({
          list: 2,
          issue: 2,
          route: 2,
        });
        expect(yield* sampled({ date_from: "-14d" })).toEqual([
          "since",
          "before",
        ]);
        expect(
          yield* sampled({ date_from: daysAgo(14), date_to: daysAgo(7) }),
        ).toEqual(["before"]);
      }),
  );

  it.effect(
    "picks an issue's top frame as for its events, and its function as for its counts",
    () =>
      Effect.gen(function* test() {
        const { detail } = yield* seeded({
          before: daysAgo(10),
          since: daysAgo(3),
        });
        expect(
          yield* detail({ date_from: "-14d", date_to: "-7d" }),
        ).toMatchObject({
          impact: { occurrences: 2 },
          function: "since",
          top_in_app_frame: { function: "before" },
        });
        expect(yield* detail({ date_from: "-14d" })).toMatchObject({
          function: "since",
          top_in_app_frame: { function: "since" },
        });
        expect(
          yield* detail({ date_from: "-5d", date_to: "-4d" }),
        ).not.toHaveProperty("top_in_app_frame");
      }),
  );

  it.effect(
    "without an offset is in the project's timezone for an issue's events, and in UTC for its counts",
    () =>
      Effect.gen(function* test() {
        const { counted, sampled } = yield* seeded({
          evening: `${dayAgo(3)}T02:00:00Z`,
          morning: `${dayAgo(3)}T15:00:00Z`,
        });
        for (const date_to of [dayAgo(3), `${dayAgo(3)}T00:00:00`]) {
          const range = { date_from: "-14d", date_to };
          expect(yield* sampled(range), date_to).toEqual(["evening"]);
          expect(yield* counted(range), date_to).toEqual({
            list: 0,
            issue: 0,
            route: 0,
          });
        }
        expect(
          yield* sampled({
            date_from: "-14d",
            date_to: `${dayAgo(3)}T00:00:00Z`,
          }),
        ).toEqual([]);
        expect(
          yield* sampled({ date_from: dayAgo(3), date_to: dayAgo(3) }),
        ).toEqual([]);
        expect(
          yield* sampled({ date_from: dayAgo(3), date_to: dayAgo(2) }),
        ).toEqual(["morning"]);
        expect(
          yield* counted({
            date_from: dayAgo(3),
            date_to: `${dayAgo(2)}T00:00:00-05:00`,
          }),
        ).toEqual({ list: 1, issue: 1, route: 1 });
      }),
  );
});
