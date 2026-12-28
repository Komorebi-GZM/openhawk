import { expect } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";

import { Fold } from "../../fold/fold.ts";
import { Projects } from "../../projects/projects.ts";
import { purgeDeletedProjects } from "../storage/project-purge.ts";
import { bucketReplayStore, ReplayStore } from "../storage/replay-store.ts";
import { bucketSymbolStore, SymbolStore } from "../storage/symbol-store.ts";
import { foldedApi } from "../testing/captured.ts";
import {
  call,
  dialectSql,
  onEachDatabase,
  portableSql,
} from "../testing/databases.ts";
import { pageOf } from "../testing/fold-records.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { sentRows } from "../testing/projected-stream.ts";
import { addProject, projectDeletes } from "../testing/projects.ts";
import { withSqlArchive } from "../testing/sql-archive.ts";

const KEY = "phx_restored";
const LOST = "phc_lost";
const CREATED = Date.parse("2026-12-20T12:00:00.000Z") / 1000;
const RESTORED = CREATED + 3600;

const Results = Schema.Struct({ results: Schema.Array(Schema.Unknown) });
const decodeResults = Schema.decodeUnknownSync(Results);

const read = (path: string, body?: unknown) =>
  Effect.map(
    withSqlArchive(
      call(
        `/api/projects/${path}`,
        {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${KEY}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        {},
      ),
      sentRows,
    ),
    (answer) => {
      expect(answer.status).toBe(200);
      return decodeResults(answer.body).results;
    },
  );

const shown = (project: number) =>
  Effect.all({
    events: read(`${project}/query/`, {
      query: { kind: "HogQLQuery", query: "select event from events" },
    }),
    people: read(`${project}/persons/`),
    recordings: read(`${project}/session_recordings/`),
  });

const NOTHING = { events: [], people: [], recordings: [] };

const RECORDED = { settings: { session_recording_opt_in: true } };

const sendAnn = Effect.fn("sendAnn")(function* (token: string) {
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  const at = Date.now() - 60_000;
  const timestamp = new Date(at).toISOString();
  const post = (path: string, body: unknown) =>
    Effect.map(
      api.call(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      ({ status }) => {
        expect(status).toBe(200);
      },
    );
  yield* post("/batch/", {
    api_key: token,
    batch: [
      {
        event: "$identify",
        distinct_id: "ann",
        timestamp,
        properties: { $set: { email: "ann@a.test" } },
      },
    ],
  });
  yield* post("/s/", [
    {
      event: "$snapshot",
      properties: {
        token,
        distinct_id: "ann",
        $session_id: "s-ann",
        $window_id: "s-ann",
        $snapshot_data: [
          { type: 4, data: { href: "https://a.test/" }, timestamp: at },
          { type: 3, data: {}, timestamp: at + 1000 },
        ],
      },
    },
  ]);
  yield* api.fold;
});

const expectAnn = Effect.fn("expectAnn")(function* (project: number) {
  const { events, people, recordings } = yield* shown(project);
  expect(events).not.toEqual([]);
  expect(people).toHaveLength(1);
  expect(recordings).toHaveLength(1);
});

const lostProject = Effect.gen(function* () {
  yield* addProject("phc_kept");
  const lost = yield* addProject(LOST, RECORDED, CREATED);
  yield* addKey(KEY);
  yield* sendAnn(LOST);
  yield* expectAnn(lost.id);
  return lost.id;
});

const deleteAndPurge = Effect.fn("deleteAndPurge")(function* (id: number) {
  const projects = yield* Projects;
  yield* projects.markDeleting(id);
  const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  yield* portableSql(
    `update projects set deleting_at = '${anHourAgo}' where id = ${id}`,
  );
  yield* purgeDeletedProjects().pipe(
    Effect.provide(
      Layer.merge(
        Layer.succeed(ReplayStore, bucketReplayStore(memoryBucket())),
        Layer.succeed(SymbolStore, bucketSymbolStore(memoryBucket())),
      ),
    ),
  );
  expect(yield* projects.get(id)).toEqual(Option.none());
});

const restoreBackup = Effect.fn("restoreBackup")(function* (lost: number) {
  yield* Effect.forEach(projectDeletes(lost), (statement) =>
    portableSql(statement),
  );
  yield* portableSql("delete from basin_cursor");
  yield* dialectSql({
    postgres: "select setval(pg_get_serial_sequence('projects', 'id'), 1)",
    d1: "update sqlite_sequence set seq = 1 where name = 'projects'",
  });
});

onEachDatabase("A project created after restoring a backup", (it) => {
  it.effect("shows nothing of a project the backup didn't have", () =>
    Effect.gen(function* () {
      const lost = yield* lostProject;
      yield* restoreBackup(lost);
      const next = yield* addProject("phc_next", {}, RESTORED);
      expect(yield* shown(next.id)).toEqual(NOTHING);
    }),
  );

  it.effect("gets nothing when the lost project's rows are read again", () =>
    Effect.gen(function* () {
      const lost = yield* lostProject;
      yield* restoreBackup(lost);
      const next = yield* addProject("phc_next", {}, RESTORED);
      const fold = yield* Fold;
      const outcome = yield* fold.applyPage(
        yield* pageOf(null, 1, sentRows, "failing"),
      );
      expect(yield* shown(next.id)).toEqual(NOTHING);
      expect(outcome).toMatchObject({
        _tag: "Applied",
        quarantined: [{ projectId: lost, sqlstate: "OH001" }],
      });
    }),
  );
});

onEachDatabase("A project created after deleting the newest one", (it) => {
  it.effect("shows its own data, even within the same second", () =>
    Effect.gen(function* () {
      yield* addKey(KEY);
      const gone = yield* addProject("phc_gone", RECORDED, CREATED);
      yield* deleteAndPurge(gone.id);
      const next = yield* addProject("phc_next", RECORDED, CREATED);
      expect(next.id).toBeGreaterThan(gone.id);
      yield* sendAnn("phc_next");
      yield* expectAnn(next.id);
    }),
  );
});

onEachDatabase("A project created by the version before", (it) => {
  it.effect("doesn't become the first project", () =>
    Effect.gen(function* () {
      const first = yield* addProject("phc_first", {}, CREATED);
      yield* dialectSql({
        postgres:
          "insert into projects (token, name) values ('phc_before', 'before')",
        d1: "insert into projects (uuid, token, token_digest, name) values ('0193f6d2-7c1e-4000-8000-000000000001', 'phc_before', 'before', 'before')",
      });
      const projects = yield* Projects;
      expect(yield* projects.firstLive([])).toMatchObject(
        Option.some({ id: first.id }),
      );
    }),
  );
});
