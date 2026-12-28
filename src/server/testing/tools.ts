import { expect } from "@effect/vitest";
import { everyApp } from "@every-app/sdk/server";
import type { ToolCallResponse } from "@every-app/sdk/testing";
import { callTool } from "@every-app/sdk/testing";
import { ConfigProvider, Context, Effect, Layer, Option, Result } from "effect";

import { Recordings } from "../../recordings/recordings.ts";
import { basinEventQuery } from "../../stacks/cloudflare/event-query.ts";
import { QueryCache, freshQueryCache } from "../hawkql/execute.ts";
import { Database } from "../http/request-services.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { TokenCache } from "../ingest/token-authority.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { EventQuery } from "../storage/event-query.ts";
import { eraseReplays } from "../storage/replay-erasures.ts";
import { bucketReplayStore, ReplayStore } from "../storage/replay-store.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { makeTools } from "../tools/index.ts";
import { adminLayer, adminQuery, seedTwoProjects } from "./admin-database.ts";
import { dataFusionForSqlite } from "./datafusion-sqlite.ts";
import { archiveQuery, issueArchive } from "./issue-archive.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { ProjectedStream } from "./projected-stream.ts";
import { hawkqlSyntax } from "./sql-archive.ts";
import { freshTokens } from "./token-cache.ts";

const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);
export const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

export const sweepToolsReplays = Effect.gen(function* sweep() {
  const firstPage = undefined;
  const jobs = yield* (yield* Recordings).pendingErasures({
    limit: 100,
    after: firstPage,
    skipProjects: [],
  });
  return yield* eraseReplays(replays, jobs);
});

const archiveRow = (project: number, index: number): StreamRecord => {
  const timestamp = new Date(Date.now() - index * 1000).toISOString();
  return {
    project_id: project,
    uuid: `0193f6d2-7c1e-7000-8000-${String(project * 1000 + index).padStart(12, "0")}`,
    event: project === 1 ? "$exception" : "event-p2",
    distinct_id: `user-${project}`,
    properties: JSON.stringify({
      $exception_type: `issue-p${project}`,
      $exception_message: "d",
    }),
    timestamp,
    received_at: timestamp,
    session_id: null,
    fingerprint: project === 1 ? "fp-1" : null,
    kind: "event",
    request_index: index,
  };
};
const archiveRows: StreamRecord[] = [];
export const addToolEvents = (
  count: number,
  changes: Partial<StreamRecord> = {},
) => {
  const size = archiveRows.length;
  archiveRows.push(
    ...Array.from({ length: count }, (_value, index) => ({
      ...archiveRow(1, size + index),
      ...changes,
    })),
  );
  return () => {
    archiveRows.length = size;
  };
};

const workerWith = (eventQuery: EventQuery["Service"]) => {
  const tools = makeTools(() =>
    Context.make(Database, Result.succeed(adminLayer)).pipe(
      Context.add(EventQuery, eventQuery),
      Context.add(ReplayStore, replays),
      Context.add(TokenCache, freshTokens()),
      Context.add(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({}),
      ),
      Context.add(QueryCache, freshQueryCache()),
    ),
  );
  return everyApp(() => new Response(null, { status: 404 }), { tools });
};
export const worker = workerWith(
  archiveQuery(
    issueArchive(archiveRows, (sql) => dataFusionForSqlite(hawkqlSyntax(sql))),
  ),
);
const lakelessWorker = workerWith(basinEventQuery(Option.none()));

export const PERSON_1 = "00000000-0000-4000-8000-000000000001";
export const NOT_FOUND = "Project not found.";

export const call = (
  name: string,
  args: Record<string, unknown>,
  orgRole = "owner",
) =>
  Effect.promise((): Promise<ToolCallResponse> =>
    callTool(worker, name, args, { user: { orgRole } }),
  );

const textOf = (response: ToolCallResponse) => {
  if ("error" in response) {
    throw new Error(`refused by the SDK: ${response.error.message}`);
  }
  const text: unknown = response.result.content[0]?.["text"];
  return {
    failed: response.result.isError === true,
    text: typeof text === "string" ? text : "",
  };
};

export const answerText = (
  name: string,
  args: Record<string, unknown>,
  orgRole?: string,
) =>
  Effect.map(call(name, args, orgRole), (response) => {
    const { failed, text } = textOf(response);
    expect(failed, text).toBe(false);
    return text;
  });

export const answer = (
  name: string,
  args: Record<string, unknown>,
  orgRole?: string,
) =>
  Effect.map(answerText(name, args, orgRole), (text): unknown =>
    JSON.parse(text),
  );

export const unavailableToolSql = Effect.promise(() =>
  callTool(
    lakelessWorker,
    "execute_sql",
    {
      project_id: 1,
      query:
        "select event from events where timestamp > now() - interval 1 day",
    },
    { user: { orgRole: "owner" } },
  ),
).pipe(Effect.map(textOf));

export const refusal = (
  name: string,
  args: Record<string, unknown>,
  orgRole?: string,
) =>
  Effect.map(call(name, args, orgRole), (response) => {
    const { failed, text } = textOf(response);
    expect(failed, text).toBe(true);
    return text;
  });

export const snapshot = (sessionId: string): IngestEvent => ({
  token: "phc_one",
  uuid: "0193f6d2-7c1e-7000-8000-0000000000f1",
  event: "$snapshot",
  distinctId: "user-1",
  properties: {
    $session_id: sessionId,
    $window_id: "w1",
    $snapshot_data: [{ type: 3, timestamp: Date.now() }],
  },
  timestamp: new Date().toISOString(),
  receivedAt: new Date().toISOString(),
});

export const issueOf = (project: number) =>
  Effect.map(
    adminQuery(
      `select id::text as id from error_issues where project_id = ${project}`,
    ),
    (rows) => String(rows[0]?.["id"]),
  );

export const seedTools = Effect.gen(function* seed() {
  yield* seedTwoProjects;
  yield* adminQuery(
    `insert into error_tracking_releases (project_id, hash_id, version, project, metadata)
      values (1, 'hash-1', '1.0.0', 'web', '{"git": {"branch": "main", "remote_url": "https://github.com/acme/web.git"}}')`,
  );
  archiveRows.splice(0, archiveRows.length, archiveRow(1, 0), archiveRow(2, 0));
}).pipe(Effect.provide(adminLayer));

export const storedBlocks = (session: string) =>
  [...bucket.objects.keys()].filter((key) =>
    key.startsWith(`p/1/s/${session}/`),
  );
