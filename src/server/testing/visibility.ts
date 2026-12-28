import { expect } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClient } from "effect/http";

import { Issues } from "../../issues/issues.ts";
import type { IssueSearch } from "../api/issue-search.ts";
import { EventQuery } from "../storage/event-query.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import * as app from "./app.ts";
import type { TestApp } from "./app.ts";
import { foldedApi } from "./captured.ts";
import { portableSql, TestDatabase } from "./databases.ts";
import { dataFusionForSqlite } from "./datafusion-sqlite.ts";
import { archiveQuery, issueArchive } from "./issue-archive.ts";
import { addKey } from "./keys.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { sentRows } from "./projected-stream.ts";
import { addProject } from "./projects.ts";
import { hawkqlSyntax } from "./sql-archive.ts";

const TOKEN = "phc_a";
const KEY = "phx_test_key";
export const IN_UTC = { projectId: 1, timezone: "UTC" };
const TEN_DAYS_MS = 10 * 86_400_000;

export const EVENTS = "/events/?limit=100&after=1970-01-01T00:00:00Z";
export const ALL_ISSUES: IssueSearch = {
  dateRange: { date_from: "all" },
  status: "all",
  orderBy: "last_seen",
  orderDirection: "DESC",
  limit: 10,
  offset: 0,
};

const Events = Schema.Struct({
  results: Schema.Array(Schema.Struct({ distinct_id: Schema.String })),
});
const Listed = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const firstId = (rows: unknown) =>
  Effect.map(
    Schema.decodeUnknownEffect(
      Schema.NonEmptyArray(Schema.Struct({ id: Schema.String })),
    )(rows),
    ([{ id }]) => id,
  );

export const send = (
  path: string,
  init: { method?: "POST" | "PATCH" | "DELETE"; body?: unknown } = {},
  changed?: TestDatabase["Service"]["layer"],
) =>
  Effect.flatMap(TestDatabase, ({ layer }) =>
    app.call(
      `/api/projects/1${path}`,
      {
        ...(init.method === undefined ? {} : { method: init.method }),
        headers: {
          authorization: `Bearer ${KEY}`,
          "content-type": "application/json",
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      { database: changed ?? layer },
    ),
  );

const remove = (distinctId: string) =>
  Effect.gen(function* () {
    const { body } = yield* send(`/persons/?distinct_id=${distinctId}`);
    const { results } = yield* Schema.decodeUnknownEffect(Listed)(body);
    const { status } = yield* send(
      `/persons/${yield* firstId(results)}/?delete_events=true`,
      { method: "DELETE" },
    );
    expect(status).toBe(202);
  }).pipe(Effect.orDie);

export const during = <Value, Failure, Requirements, Changes>(
  request: Effect.Effect<Value, Failure, Requirements>,
  change: (read: number) => Effect.Effect<unknown, unknown, Changes>,
) =>
  Effect.gen(function* () {
    const reads = { total: 0, running: 0, most: 0 };
    const archive = issueArchive(sentRows, (sql) =>
      dataFusionForSqlite(hawkqlSyntax(sql)),
    );
    const changes = yield* Effect.context<Changes>();
    const client = HttpClient.make((sent) =>
      Effect.gen(function* () {
        reads.total += 1;
        reads.running += 1;
        reads.most = Math.max(reads.most, reads.running);
        const read = reads.total;
        const answer = yield* archive.client.execute(sent);
        yield* change(read).pipe(Effect.provideContext(changes), Effect.orDie);
        yield* Effect.sleep("20 millis");
        reads.running -= 1;
        return answer;
      }),
    );
    const answer = yield* Effect.provideService(
      request,
      EventQuery,
      archiveQuery({ ...archive, client }),
    );
    return { answer, reads };
  });

export const people = (body: unknown) =>
  Effect.map(Schema.decodeUnknownEffect(Events)(body), ({ results }) =>
    [...new Set(results.map((row) => row.distinct_id))].toSorted(),
  );

export const issueId = Effect.flatMap(
  portableSql("select id from error_issues where project_id = 1"),
  firstId,
);

export const issueEventsQuery = (id: string) => ({
  kind: "ErrorTrackingIssueEventsQuery",
  issueId: id,
  source: {
    kind: "EventsQuery",
    event: "$exception",
    select: ["*", "person_display_name"],
    where: [`issue_id = toUUID('${id}')`],
    after: "all",
  },
});

export const issuePath = Effect.map(
  issueId,
  (id) => `/error_tracking/issues/${id}/`,
);

export const untitledIssuePath = Effect.tap(issuePath, () =>
  portableSql(
    "update error_issues set name = null, description = null where project_id = 1",
  ),
);

export const removeOn =
  (removals: Readonly<Record<number, string>>) => (read: number) => {
    const distinctId = removals[read];
    return distinctId === undefined ? Effect.void : remove(distinctId);
  };

export const removeAfter = (
  query: keyof Issues["Service"],
  distinctId: string,
) =>
  Effect.gen(function* () {
    const { layer } = yield* TestDatabase;
    const outside = yield* Effect.context<TestApp | TestDatabase>();
    let removed = false;
    const removeOnce = Effect.suspend(() => {
      if (removed) {
        return Effect.void;
      }
      removed = true;
      return Effect.provideContext(remove(distinctId), outside);
    });
    const watched = (issues: Issues["Service"]) =>
      new Proxy(issues, {
        get: (target, name) => {
          const value: unknown = Reflect.get(target, name);
          return name === query && typeof value === "function"
            ? (...args: readonly unknown[]) => {
                const answer: unknown = Reflect.apply(value, target, args);
                return Effect.isEffect(answer)
                  ? Effect.tap(answer, () => removeOnce)
                  : answer;
              }
            : value;
        },
      });
    return Layer.effect(Issues, Effect.map(Issues, watched)).pipe(
      Layer.provideMerge(layer),
    );
  });

const timestamp = new Date(Date.now() - TEN_DAYS_MS).toISOString();

const visit = (distinctId: string) => ({
  event: "$pageview",
  distinct_id: distinctId,
  timestamp,
});

const broke = (distinctId: string, value: string) => ({
  event: "$exception",
  distinct_id: distinctId,
  timestamp,
  properties: {
    $exception_list: [{ type: "Error", value }],
    $exception_fingerprint: "broke",
  },
});

export const seedIssue = Effect.gen(function* () {
  yield* addProject(TOKEN);
  yield* addKey(KEY);
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  const { status } = yield* api.call("/batch/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      api_key: TOKEN,
      batch: [
        visit("user-1"),
        visit("user-2"),
        visit("user-3"),
        broke("user-2", "seen by user-2"),
        broke("user-3", "seen by user-3"),
      ],
    }),
  });
  expect(status).toBe(200);
  yield* api.fold;
});
