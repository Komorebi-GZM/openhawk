import { expect } from "@effect/vitest";
import { Effect, Layer, Schema, Scope } from "effect";

import { Purge } from "../../purge/purge.ts";
import { bucketReplayStore } from "../storage/replay-store.ts";
import { ORIGIN, TestApp } from "../testing/app.ts";
import type { Sent } from "../testing/app.ts";
import { foldedApi } from "../testing/captured.ts";
import {
  call,
  onEachDatabase,
  portableSql,
  TestDatabase,
} from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { updatedByNewerVersion } from "../testing/newer-version.ts";
import { addProject } from "../testing/projects.ts";
import { ORG_ID } from "../testing/users.ts";

const headers = {
  authorization: "Bearer phx_owner",
  "content-type": "application/json",
};
const capture = {
  method: "POST",
  headers,
  body: JSON.stringify({
    api_key: "phc_one",
    event: "visit",
    distinct_id: "ann",
  }),
} as const;

const start = Effect.gen(function* () {
  yield* addProject("phc_one");
  yield* addKey("phx_owner", { orgId: ORG_ID });
  const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
  expect(yield* api.call("/i/v0/e/", capture)).toMatchObject({ status: 200 });
  yield* api.fold;
});

const stored = Effect.all({
  projects: portableSql("select id, deleting_at from projects"),
  people: portableSql("select id from persons"),
  erased: portableSql("select distinct_id from basin_erasure"),
});

const decodePeople = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.Struct({ id: Schema.String })]),
);

const bulk = (body: object): [string, Sent] => [
  "/api/projects/1/persons/bulk_delete/",
  { method: "POST", headers, body: JSON.stringify(body) },
];
const remove = (path: string): [string, Sent] => [
  path,
  { method: "DELETE", headers },
];

const deletions = Effect.gen(function* () {
  const [{ id }] = decodePeople((yield* stored).people);
  return [
    remove("/api/projects/1/"),
    remove(`/api/organizations/${ORG_ID}/projects/1/`),
    remove(`/api/projects/1/persons/${id}/`),
    bulk({ distinct_ids: ["ann"], delete_events: true }),
    bulk({ ids: [id], delete_recordings: true, keep_person: true }),
  ] as const;
});

onEachDatabase("Deleting after going back a version", (it) => {
  it.effect("is refused, and nothing is marked or deleted", () =>
    Effect.gen(function* () {
      yield* start;
      yield* updatedByNewerVersion;
      const before = yield* stored;
      for (const [path, sent] of yield* deletions) {
        expect(yield* call(path, sent, {}), path).toMatchObject({
          status: 409,
          body: {
            code: "conflict",
            detail:
              "This database was updated by a newer version of OpenHawk. Update again, then delete.",
          },
        });
      }
      expect(yield* stored).toEqual(before);
    }),
  );

  it.effect("is refused when the check fails", () =>
    Effect.gen(function* () {
      yield* start;
      const { layer } = yield* TestDatabase;
      const purge = yield* Purge;
      const database = Layer.merge(
        layer,
        Layer.succeed(Purge, {
          ...purge,
          outdated: Effect.die(new Error("no answer")),
        }),
      );
      const { answer } = yield* TestApp;
      const before = yield* stored;
      for (const [path, sent] of yield* deletions) {
        const response = yield* answer(new Request(`${ORIGIN}${path}`, sent), {
          database,
        });
        expect(response.status, path).toBe(500);
      }
      expect(yield* stored).toEqual(before);
    }),
  );

  it.effect("keeps the marks of a deletion that the update overtakes", () =>
    Effect.gen(function* () {
      yield* start;
      const tested = yield* TestDatabase;
      const purge = yield* Purge;
      const { answer } = yield* TestApp;
      const [project, , person] = yield* deletions;
      for (const [path, sent] of [person, project]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const scope = yield* Effect.scope;
            const overtaken = Effect.tap(purge.outdated, () =>
              updatedByNewerVersion.pipe(
                Effect.provideService(Scope.Scope, scope),
                Effect.provideService(TestDatabase, tested),
              ),
            );
            const response = yield* answer(
              new Request(`${ORIGIN}${path}?delete_events=true`, sent),
              {
                database: Layer.merge(
                  tested.layer,
                  Layer.succeed(Purge, { ...purge, outdated: overtaken }),
                ),
              },
            );
            expect(response.ok, path).toBe(true);
          }),
        );
      }
      expect(yield* stored).toMatchObject({
        people: [],
        erased: [{ distinct_id: "ann" }],
      });
      expect(
        yield* portableSql("select id from projects where deleting_at is null"),
      ).toEqual([]);
    }),
  );

  it.effect("keeps a deleted project closed for new events", () =>
    Effect.gen(function* () {
      yield* start;
      const [removal] = yield* deletions;
      expect(yield* call(...removal, {})).toMatchObject({
        status: 204,
      });
      yield* updatedByNewerVersion;
      const before = yield* stored;
      const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
      yield* portableSql("delete from basin_cursor");
      yield* api.call("/i/v0/e/", {
        ...capture,
        body: capture.body.replace("ann", "bob"),
      });
      yield* api.fold;
      expect(yield* stored).toEqual(before);
    }),
  );
});
