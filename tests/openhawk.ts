import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import {
  ConfigProvider,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schedule,
  Schema,
} from "effect";
import { Playwright } from "effect-playwright";
import { Digest, SecureRandom } from "effect/crypto";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { ApiKeys } from "../src/api-keys/api-keys.ts";
import { Projects } from "../src/projects/projects.ts";
import { hashSecret, mintSecret } from "../src/server/api/auth.ts";
import { defaultStarters } from "../src/server/api/default-dashboard.ts";
import { mintProjectToken } from "../src/server/api/projects.ts";
import { purgeDeletedProjects } from "../src/server/storage/project-purge.ts";
import {
  ReplayStore,
  bucketReplayStore,
} from "../src/server/storage/replay-store.ts";
import { decodeStreamRecord } from "../src/server/storage/stream-record.ts";
import {
  SymbolStore,
  bucketSymbolStore,
} from "../src/server/storage/symbol-store.ts";
import { memoryBucket } from "../src/server/testing/memory-bucket.ts";
import { Database, portableSql } from "./database.ts";
import {
  LAKE_STAND_IN_URL,
  OPENHAWK_URL,
  POSTGRES_GATE_URL,
} from "./endpoints.ts";

export { OPENHAWK_URL } from "./endpoints.ts";
const EnvLocal = Layer.unwrap(
  Effect.gen(function* envLocal() {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const file = yield* path.fromFileUrl(
      new URL("../.env.local", import.meta.url),
    );
    return (yield* fs.exists(file))
      ? ConfigProvider.layerAdd(ConfigProvider.fromDotEnv({ path: file }))
      : Layer.empty;
  }),
);

const Platform = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  SecureRandom.layerWebCrypto,
  Digest.layerWebCrypto,
);

const Stores = Layer.merge(
  Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
  Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
);

const Services = Stores.pipe(
  Layer.provideMerge(Database),
  Layer.provideMerge(EnvLocal),
  Layer.provideMerge(Platform),
);

interface TestProject {
  readonly id: number;
  readonly token: string;
  readonly apiKey: string;
  readonly apiKeyId: string;
}

export class E2EProject extends Context.Service<E2EProject, TestProject>()(
  "openhawk/tests/E2EProject",
) {}

interface ProjectOptions {
  readonly recording?: boolean;
}

const KEY_OWNER = {
  ownerId: "dev-user",
  ownerEmail: null,
  orgId: "dev-org",
  orgName: null,
};

const createProject = Effect.fn("createProject")(function* createProject(
  name: string,
  options: ProjectOptions = {},
) {
  const token = yield* mintProjectToken;
  const { value, mask } = yield* mintSecret;
  const hash = yield* hashSecret(value);
  const project = yield* (yield* Projects).create({
    token,
    name,
    anonymizeIps: false,
    retentionDays: 30,
    settings:
      options.recording === true ? { session_recording_opt_in: true } : {},
    author: { authorId: null, authorEmail: null },
    starters: yield* defaultStarters,
  });
  const key = yield* (yield* ApiKeys).create({
    ...KEY_OWNER,
    label: "e2e",
    description: null,
    scopes: ["*"],
    scopedTeams: [project.id],
    scopedOrganizations: [],
    secretHash: hash,
    maskValue: mask,
  });
  const created: TestProject = {
    id: project.id,
    token: project.token,
    apiKey: value,
    apiKeyId: key.id,
  };
  return created;
});

const HOUR_MS = 60 * 60 * 1000;

export const markedDeletingAnHourAgo = (id: number) =>
  portableSql(
    `update projects set deleting_at = '${new Date(Date.now() - HOUR_MS).toISOString()}' where id = ${id}`,
  );

const deleteProject = Effect.fn("deleteProject")(function* deleteProject({
  id,
  apiKeyId,
}: TestProject) {
  yield* (yield* ApiKeys).remove({ ownerId: KEY_OWNER.ownerId, id: apiKeyId });
  yield* (yield* Projects).markDeleting(id);
  yield* markedDeletingAnHourAgo(id);
  yield* purgeDeletedProjects();
  yield* HttpClient.execute(
    HttpClientRequest.post(`${LAKE_STAND_IN_URL}/drop-project?project=${id}`),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
  );
  yield* Effect.flatMap(
    (yield* Projects).get(id),
    Option.match({
      onNone: () => Effect.void,
      onSome: () => Effect.die(new Error(`project ${id} was not purged`)),
    }),
  );
});

export const scopedProject = (name: string, options?: ProjectOptions) =>
  Effect.acquireRelease(createProject(name, options), (project) =>
    Effect.orDie(deleteProject(project)),
  );
export const e2eProject = (name: string, options?: ProjectOptions) =>
  Layer.effect(
    E2EProject,
    Effect.acquireRelease(createProject(name, options), (project) =>
      Effect.orDie(deleteProject(project)),
    ),
  ).pipe(Layer.provideMerge(Services));

export const rows = <Row extends Schema.Constraint, Requires>(
  row: Row,
  statement: Effect.Effect<readonly unknown[], unknown, Requires>,
) => Effect.flatMap(statement, Schema.decodeUnknownEffect(Schema.Array(row)));

const POLL = Schedule.spaced("250 millis").pipe(
  Schedule.upTo({ duration: "30 seconds" }),
);

class AssertionFailed extends Data.TaggedError("AssertionFailed")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export const poll = <Value, Failure, Services>(
  effect: Effect.Effect<Value, Failure, Services>,
  assertion: (value: Value) => void,
) =>
  effect.pipe(
    Effect.flatMap((value) =>
      Effect.try({
        try: () => {
          assertion(value);
        },
        catch: (cause) =>
          new AssertionFailed({
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      }),
    ),
    Effect.retry(POLL),
  );

const JsonText = Schema.fromJsonString(Schema.Unknown);

export const parseJson = Schema.decodeUnknownEffect(JsonText);

interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
  readonly text: string;
}

export const api = Effect.fn("api")(function* api(
  path: string,
  method: "GET" | "DELETE" | "POST" = "GET",
  body?: unknown,
) {
  const project = yield* E2EProject;
  const request = HttpClientRequest.make(method)(
    `${OPENHAWK_URL}/api/projects/${project.id}${path}`,
  ).pipe(HttpClientRequest.bearerToken(project.apiKey));
  const response = yield* HttpClient.execute(
    body === undefined
      ? request
      : HttpClientRequest.bodyJsonUnsafe(request, body),
  );
  const text = yield* response.text;
  const mediaType = response.headers["content-type"]?.split(";")[0];
  const answer: ApiResponse = {
    status: response.status,
    body:
      mediaType === "application/json" && text !== ""
        ? yield* parseJson(text)
        : undefined,
    text,
  };
  return answer;
});

export const capture = Effect.fn("capture")(function* capture(
  event: string,
  distinctId: string,
  timestamp: string,
  properties: Readonly<Record<string, unknown>> = {},
) {
  const project = yield* E2EProject;
  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${OPENHAWK_URL}/i/v0/e/`).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        api_key: project.token,
        event,
        distinct_id: distinctId,
        timestamp,
        properties,
      }),
    ),
  ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
  yield* response.text;
});

export const sendWindowSnapshots = Effect.fn("sendWindowSnapshots")(
  function* sendWindowSnapshots(
    distinctId: string,
    sessionId: string,
    windowId: string,
    snapshots: readonly unknown[],
  ) {
    const project = yield* E2EProject;
    const response = yield* HttpClient.execute(
      HttpClientRequest.post(`${OPENHAWK_URL}/s/`).pipe(
        HttpClientRequest.bodyJsonUnsafe([
          {
            event: "$snapshot",
            distinct_id: distinctId,
            properties: {
              token: project.token,
              $session_id: sessionId,
              $window_id: windowId,
              $snapshot_data: snapshots,
            },
          },
        ]),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    yield* response.text;
  },
);

export const sendSnapshots = (
  distinctId: string,
  sessionId: string,
  snapshots: readonly unknown[],
) =>
  sendWindowSnapshots(distinctId, sessionId, `${sessionId}-window`, snapshots);

export const pageSnapshots = (href: string, start: number) => [
  { type: 4, timestamp: start, data: { href, width: 800, height: 600 } },
  {
    type: 2,
    timestamp: start + 1,
    data: {
      node: { type: 0, id: 1, childNodes: [] },
      initialOffset: { left: 0, top: 0 },
    },
  },
];

export const apiJson = <Body extends Schema.Constraint>(
  path: string,
  schema: Body,
) =>
  Effect.flatMap(api(path), ({ body }) =>
    Schema.decodeUnknownEffect(schema)(body),
  );

const Person = Schema.Struct({
  id: Schema.String,
  distinct_ids: Schema.Array(Schema.String),
  is_identified: Schema.Boolean,
  properties: Schema.Record(Schema.String, Schema.Unknown),
});

export const personOf = (distinctId: string) =>
  Effect.map(
    apiJson(
      `/persons/?distinct_id=${encodeURIComponent(distinctId)}`,
      Schema.Struct({ results: Schema.Array(Person) }),
    ),
    ({ results }) => results[0],
  );

export const runCron = (schedule: string) =>
  Effect.gen(function* post() {
    const response = yield* HttpClient.execute(
      HttpClientRequest.post(`${OPENHAWK_URL}/__everyapp/cron`).pipe(
        HttpClientRequest.bodyText(schedule),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    return yield* response.text;
  }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp));

export const readText = (url: URL) =>
  Effect.gen(function* read() {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(yield* path.fromFileUrl(url));
  });

export const posthogJs = (bundle: string, release = "posthog-js") =>
  readText(
    new URL(`../node_modules/${release}/dist/${bundle}`, import.meta.url),
  );

export const newPage = Effect.gen(function* newPage() {
  const browser = yield* Playwright.Browser;
  return yield* Effect.acquireRelease(
    browser.newPage({ permissions: ["local-network-access"] }),
    (page) => Effect.ignore(page.close),
  );
});

const LakeAnswer = Schema.Struct({
  columns: Schema.Array(Schema.String),
  results: Schema.Array(Schema.Array(Schema.Unknown)),
});

export const rawRows = Effect.fn("rawRows")(function* rawRows(
  projectId: number,
) {
  const response = yield* HttpClient.execute(
    HttpClientRequest.get(`${LAKE_STAND_IN_URL}/rows?project=${projectId}`),
  );
  const batch = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Unknown))(
    yield* response.json,
  );
  return yield* Effect.forEach(batch, (row) =>
    Effect.fromResult(decodeStreamRecord(row)),
  );
});

export const catalogReads = Effect.gen(function* catalogReads() {
  const response = yield* HttpClient.execute(
    HttpClientRequest.get(`${LAKE_STAND_IN_URL}/catalog-reads`),
  );
  return yield* Schema.decodeUnknownEffect(Schema.Finite)(yield* response.json);
});

export const waitForStream = (projectId: number) =>
  poll(rawRows(projectId), (batch) => {
    if (batch.length === 0) {
      throw new Error("Waiting for the first stream batch");
    }
  });

export const lakeRows = Effect.fn("lakeRows")(function* lakeRows(
  query: string,
) {
  const project = yield* E2EProject;
  const response = yield* HttpClient.execute(
    HttpClientRequest.post(
      `${OPENHAWK_URL}/api/projects/${project.id}/query`,
    ).pipe(
      HttpClientRequest.bearerToken(project.apiKey),
      HttpClientRequest.bodyJsonUnsafe({
        query: { kind: "HogQLQuery", query },
      }),
    ),
  );
  const answer = yield* Schema.decodeUnknownEffect(LakeAnswer)(
    yield* response.json,
  );
  return answer.results.map((row) =>
    Object.fromEntries(answer.columns.map((column, at) => [column, row[at]])),
  );
});

export const parsed = (text: string): unknown => JSON.parse(text);

export const literal = (text: string): string =>
  `'${text.replaceAll("'", "''")}'`;

export const gate = (state: "down" | "up") =>
  HttpClient.execute(
    HttpClientRequest.post(`${POSTGRES_GATE_URL}/${state}`),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.orDie,
  );

export const postgresDown = Effect.acquireRelease(gate("down"), () =>
  gate("up"),
);
