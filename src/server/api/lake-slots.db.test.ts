import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient } from "effect/http";

import { EventQuery } from "../storage/event-query.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import {
  call,
  dialectSql,
  onEachDatabase,
  portableSql,
} from "../testing/databases.ts";
import { dataFusionForSqlite } from "../testing/datafusion-sqlite.ts";
import { archiveQuery, issueArchive } from "../testing/issue-archive.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { hawkqlSyntax } from "../testing/sql-archive.ts";
import { signedIn } from "../testing/users.ts";
import {
  issueEventsQuery,
  issueId,
  seedIssue,
  untitledIssuePath,
} from "../testing/visibility.ts";

const KEY = "phx_test_key";
const TEST_TIMEOUT_MS = 60_000;
const replays = bucketReplayStore(memoryBucket());

interface Asked {
  readonly path: string;
  readonly method?: "POST" | "PATCH";
  readonly body?: unknown;
}

const post = (path: string, body: unknown): Asked => ({
  path,
  method: "POST",
  body,
});

const everyRead = Effect.gen(function* () {
  yield* seedIssue;
  const issue = yield* untitledIssuePath;
  const id = yield* issueId;
  return {
    events: { path: "/events/?limit=5" },
    "an events query": post("/query/", {
      query: { kind: "EventsQuery", select: ["uuid", "event"] },
    }),
    "an issue's events": post("/query/", { query: issueEventsQuery(id) }),
    "an issue search": post("/error_tracking/query/issues/", {
      status: "all",
      dateRange: { date_from: "all" },
    }),
    "an issue's detail": post("/error_tracking/query/issue/", {
      issueId: id,
      dateRange: { date_from: "all" },
    }),
    "untitled issues": { path: "/error_tracking/issues/" },
    "an untitled issue": { path: issue },
    "a new name": { path: issue, method: "PATCH", body: { name: "Checkout" } },
    "recordings by event": {
      path: `/session_recordings/?events=${encodeURIComponent('[{"id":"$pageview","type":"events"}]')}`,
    },
  } satisfies Record<string, Asked>;
});

const take = (lane: "api" | "app", slots: number) =>
  dialectSql({
    postgres: `insert into query_slots (project_id, lane, slot, holder, expires_at)
      select 1, '${lane}', slot, gen_random_uuid(), now() + interval '60 seconds'
      from generate_series(0, ${slots - 1}) as slot`,
    d1: `insert into query_slots (project_id, lane, slot, holder, expires_at)
      with recursive taken(slot) as (select 0
        union all select slot + 1 from taken where slot < ${slots - 1})
      select 1, '${lane}', slot, 'other', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '60 seconds')
      from taken`,
  });

const archive = () =>
  issueArchive(sentRows, (sql) => dataFusionForSqlite(hawkqlSyntax(sql)));

const ask = (
  { path, method, body }: Asked,
  from: "key" | "app",
  {
    lake = archive(),
    deadlineMs,
  }: {
    lake?: ReturnType<typeof archive>;
    deadlineMs?: number;
  } = {},
) =>
  call(
    `/api/projects/1${path}`,
    {
      ...(method === undefined ? {} : { method }),
      headers: {
        "content-type": "application/json",
        ...(from === "key" ? { authorization: `Bearer ${KEY}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    {
      replays,
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
      ...(from === "app" ? { user: signedIn("viewer") } : {}),
    },
  ).pipe(Effect.provideService(EventQuery, archiveQuery(lake)));

const statusesOf = (
  reads: Readonly<Record<string, Asked>>,
  send: (asked: Asked) => ReturnType<typeof ask>,
) =>
  Effect.map(
    Effect.forEach(
      Object.entries(reads),
      ([name, asked]) =>
        Effect.map(send(asked), ({ status }) => [name, status] as const),
      { concurrency: "unbounded" },
    ),
    (answers) => Object.fromEntries(answers),
  );

const all = (reads: Readonly<Record<string, Asked>>, status: number) =>
  Object.fromEntries(Object.keys(reads).map((name) => [name, status]));

onEachDatabase("Reading events outside the SQL editor", (it) => {
  it.effect(
    "is refused to a key when the project's key slots stay taken, but not to the app",
    () =>
      Effect.gen(function* () {
        const reads = yield* everyRead;
        yield* take("api", 3);
        expect(yield* statusesOf(reads, (asked) => ask(asked, "key"))).toEqual(
          all(reads, 429),
        );
        expect(yield* statusesOf(reads, (asked) => ask(asked, "app"))).toEqual(
          all(reads, 200),
        );
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect(
    "stops at the time limit and gives its slot back",
    () =>
      Effect.gen(function* () {
        const reads = yield* everyRead;
        const lake = {
          ...archive(),
          client: HttpClient.make(() => Effect.never),
        };
        for (const [name, asked] of Object.entries(reads)) {
          const { status } = yield* ask(asked, "key", {
            lake,
            deadlineMs: 500,
          });
          expect(status, name).toBe(504);
        }
        expect(yield* portableSql("select * from query_slots")).toEqual([]);
      }),
    TEST_TIMEOUT_MS,
  );

  it.effect("needs no slot for an issue whose title is stored", () =>
    Effect.gen(function* () {
      const reads = yield* everyRead;
      const named = yield* ask(reads["a new name"], "key");
      expect(named.status).toBe(200);
      yield* portableSql(
        "update error_issues set description = 'stored' where project_id = 1",
      );
      yield* take("api", 3);
      expect(
        (yield* ask(reads["an untitled issue"], "key")).body,
      ).toMatchObject({ name: "Checkout", description: "stored" });
    }),
  );
});
