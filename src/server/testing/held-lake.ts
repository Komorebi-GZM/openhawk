import {
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Redacted,
  Schedule,
} from "effect";
import { HttpBody, HttpClient } from "effect/http";

import { postgresDatabase, requestPgLayer } from "../../db/database.ts";
import { EventQuery } from "../storage/event-query.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import * as app from "./app.ts";
import { TestDatabase } from "./databases.ts";
import { archiveQuery, issueArchive } from "./issue-archive.ts";
import { addKey } from "./keys.ts";
import { memoryBucket } from "./memory-bucket.ts";
import { addProject } from "./projects.ts";
import { hawkqlSyntax, sample } from "./sql-archive.ts";
import { testDatabaseUrl } from "./test-database.ts";
import { signedIn } from "./users.ts";

export const replays = bucketReplayStore(memoryBucket());
const ROWS = [sample(1, 1), sample(1, 2), sample(2, 1)];
const KEYS = { 1: "phx_one", 2: "phx_two" };

export const twoProjects = Effect.gen(function* () {
  yield* addProject("phc_one");
  yield* addProject("phc_two");
  yield* addKey(KEYS[1], { scopedTeams: [1] });
  yield* addKey(KEYS[2], { scopedTeams: [2] });
});

const STOPPING = "100 millis";

const lakeOf = (holds: (query: string) => boolean) =>
  Effect.gen(function* () {
    const archive = issueArchive(ROWS, hawkqlSyntax);
    const opened = yield* Deferred.make<void>();
    const reads = { running: 0, most: 0 };
    const real = archive.client;
    archive.client = HttpClient.make((request) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          reads.running += 1;
          reads.most = Math.max(reads.most, reads.running);
        }),
        () => {
          const sent =
            request.body instanceof HttpBody.Uint8Array
              ? new TextDecoder().decode(request.body.body)
              : "";
          return Effect.andThen(
            holds(sent) ? Deferred.await(opened) : Effect.void,
            real.execute(request),
          );
        },
        () =>
          Effect.andThen(
            Effect.sleep(STOPPING),
            Effect.sync(() => {
              reads.running -= 1;
            }),
          ),
      ),
    );
    return { archive, reads, open: Deferred.done(opened, Exit.void) };
  });

type LakeStandIn = Effect.Success<ReturnType<typeof lakeOf>>;

interface Asked {
  readonly from: "dashboard" | "key";
  readonly event: string;
  readonly project?: 1 | 2;
}

export const requestDatabase = Effect.gen(function* () {
  const { dialect, layer: shared } = yield* TestDatabase;
  return dialect === "d1"
    ? shared
    : postgresDatabase(requestPgLayer(Redacted.value(yield* testDatabaseUrl)));
}).pipe(
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  Effect.orDie,
);

export const ask = (
  { archive }: LakeStandIn,
  { from, event, project = 1 }: Asked,
  resources: Partial<app.TestResources> = {},
) => {
  const query = `select count() as total from events where event != '${event}'`;
  const sent = Effect.flatMap(requestDatabase, (database) =>
    app.call(
      `/api/projects/${project}/query/`,
      {
        method: "POST",
        headers:
          from === "key" ? { authorization: `Bearer ${KEYS[project]}` } : {},
        body: JSON.stringify({ query: { kind: "HogQLQuery", query } }),
      },
      {
        replays,
        ...(from === "dashboard" ? { user: signedIn("viewer") } : {}),
        ...resources,
        database,
      },
    ),
  );
  return Effect.provideService(sent, EventQuery, archiveQuery(archive));
};

export const start = (
  lake: LakeStandIn,
  count: number,
  asked: Asked,
  resources?: Partial<app.TestResources>,
) =>
  Effect.forEach(
    Array.from({ length: count }, (_unused, at) => at),
    (at) =>
      Effect.forkChild(
        ask(
          lake,
          { ...asked, event: `${asked.event}-${String(at)}` },
          resources,
        ),
      ),
  );

export const reading = ({ reads }: LakeStandIn, count: number) =>
  Effect.repeat(
    Effect.sync(() => reads.running),
    {
      schedule: Schedule.spaced("5 millis"),
      until: (running) => running === count,
    },
  ).pipe(Effect.timeout("10 seconds"));

export const held = () => lakeOf((query) => query.includes("held"));

export const statuses = (asked: readonly Fiber.Fiber<app.Answer, unknown>[]) =>
  Effect.map(Effect.forEach(asked, Fiber.join), (answers) =>
    answers.map(({ status }) => status),
  );
