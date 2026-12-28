import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { EventSink } from "../ingest/event-sink.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { ReplayStore, bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { ProjectedStream } from "../testing/projected-stream.ts";

const replays = bucketReplayStore(memoryBucket());
const sinkLayer = ProjectedStream.pipe(
  Layer.provide(WebCryptoLayer),
  Layer.provide(Layer.merge(adminLayer, Layer.succeed(ReplayStore, replays))),
);

const KEY = "phx_test_key";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

let counter = 0;
const identify = (
  type: string,
  key: string,
  set: Record<string, unknown>,
  timestamp: string,
): IngestEvent => {
  counter += 1;
  return {
    token: "phc_test",
    uuid: `0193f6d2-7c1e-7000-8000-${String(counter).padStart(12, "0")}`,
    event: "$groupidentify",
    distinctId: "user-1",
    properties: { $group_type: type, $group_key: key, $group_set: set },
    timestamp,
    receivedAt: timestamp,
  };
};

const write = (batch: readonly IngestEvent[]) =>
  Effect.flatMap(EventSink, (sink) => sink.write(batch));

const call = (path: string, key: string | null = KEY) =>
  Effect.map(
    app.call(
      `/api/projects${path}`,
      key === null ? {} : { headers: { authorization: `Bearer ${key}` } },
      { database: adminLayer, replays },
    ),
    ({ status, body }) => ({ status, body }),
  );

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate basin_receipts, basin_retention, basin_erasure, person_distinct_ids, persons, group_type_mappings, groups, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_test', 'test'), ('phc_other', 'other')",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'test', '${yield* hashedKey(KEY)}')`,
    );
    yield* write([
      identify(
        "organization",
        "org-1",
        { name: "Acme" },
        "2026-12-07T10:00:00Z",
      ),
      identify(
        "organization",
        "org-2",
        { name: "Globex" },
        "2026-12-07T11:00:00Z",
      ),
      identify("project", "p-1", {}, "2026-12-07T12:00:00Z"),
    ]);
  }).pipe(Effect.provide(Layer.merge(sinkLayer, adminLayer))),
);

layer(Layer.mergeAll(sinkLayer, adminLayer, app.testApp), {
  excludeTestServices: true,
})("groups API", (it) => {
  it.effect("needs a key for the project", () =>
    Effect.gen(function* test() {
      expect((yield* call("/1/groups_types/", null)).status).toBe(401);
      expect((yield* call("/2/groups_types/")).status).toBe(403);
    }),
  );

  it.effect("lists group types", () =>
    Effect.gen(function* test() {
      expect(yield* call("/@current/groups_types/")).toEqual({
        status: 200,
        body: [
          {
            group_type: "organization",
            group_type_index: 0,
            name_singular: null,
            name_plural: null,
            detail_dashboard: null,
            default_columns: null,
            created_at: "2026-12-07T10:00:00Z",
          },
          expect.objectContaining({
            group_type: "project",
            group_type_index: 1,
          }),
        ],
      });
    }),
  );

  it.effect(
    "lists one type's groups newest first, searches, and 400s no index",
    () =>
      Effect.gen(function* test() {
        expect(yield* call("/1/groups/?group_type_index=0")).toEqual({
          status: 200,
          body: {
            next: null,
            previous: null,
            results: [
              {
                group_type_index: 0,
                group_key: "org-2",
                group_properties: { name: "Globex" },
                created_at: "2026-12-07T11:00:00Z",
              },
              expect.objectContaining({ group_key: "org-1" }),
            ],
          },
        });
        const keyOf = (path: string) =>
          Effect.map(
            call(path),
            ({ body }) =>
              JSON.stringify(body).match(/"group_key":"[^"]*"/gu) ?? [],
          );
        expect(
          yield* keyOf("/1/groups/?group_type_index=0&search=acm"),
        ).toEqual(['"group_key":"org-1"']);
        expect(
          yield* keyOf("/1/groups/?group_type_index=0&search=ORG-2"),
        ).toEqual(['"group_key":"org-2"']);
        expect(
          yield* keyOf("/1/groups/?group_type_index=0&search=org-"),
        ).toEqual([]);
        expect(
          yield* keyOf("/1/groups/?group_type_index=0&group_key=G-1"),
        ).toEqual(['"group_key":"org-1"']);
        expect((yield* call("/1/groups/")).status).toBe(400);
        expect((yield* call("/1/groups/?group_type_index=x")).status).toBe(400);
      }),
  );

  it.effect("pages 100 at a time with a keyset cursor", () =>
    Effect.gen(function* test() {
      yield* write(
        Array.from({ length: 150 }, (_unused, index) =>
          identify(
            "team",
            `t-${String(index).padStart(3, "0")}`,
            {},
            "2026-12-07T09:00:00Z",
          ),
        ),
      );
      const first = yield* call("/1/groups/?group_type_index=2");
      const Page = Schema.Struct({
        next: Schema.NullOr(Schema.String),
        results: Schema.Array(Schema.Struct({ group_key: Schema.String })),
      });
      const page = yield* Schema.decodeUnknownEffect(Page)(first.body);
      expect(page.results).toHaveLength(100);
      expect(page.results.at(0)?.group_key).toBe("t-149");
      const next = new URL(page.next ?? "");
      const cursor = next.searchParams.get("cursor") ?? "";
      expect(cursor).toMatch(/^[\w-]+=*$/u);
      expect(cursor.length % 4).toBe(0);
      expect(
        JSON.parse(atob(cursor.replaceAll("-", "+").replaceAll("_", "/"))),
      ).toHaveProperty("k", "t-050");
      const second = yield* Schema.decodeUnknownEffect(Page)(
        (yield* call(`/1/groups/${next.search}`)).body,
      );
      const standard = new URLSearchParams(next.search);
      standard.set(
        "cursor",
        cursor.replaceAll("-", "+").replaceAll("_", "/").replaceAll("=", ""),
      );
      expect(
        yield* Schema.decodeUnknownEffect(Page)(
          (yield* call(`/1/groups/?${standard.toString()}`)).body,
        ),
      ).toEqual(second);
      expect(second.next).toBeNull();
      expect(second.results.map((row) => row.group_key)).toEqual(
        Array.from(
          { length: 50 },
          (_unused, index) => `t-${String(49 - index).padStart(3, "0")}`,
        ),
      );
    }),
  );

  it.effect("keeps a query-string key in the next link", () =>
    Effect.gen(function* test() {
      yield* write(
        Array.from({ length: 101 }, (_unused, index) =>
          identify("team", `t-${index}`, {}, "2026-12-07T09:00:00Z"),
        ),
      );
      const first = yield* call(
        `/1/groups/?group_type_index=2&personal_api_key=${KEY}`,
        null,
      );
      const { next } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ next: Schema.URLFromString }),
      )(first.body);
      const second = yield* call(`/1/groups/${next.search}`, null);
      expect(second.status).toBe(200);
    }),
  );

  it.effect("finds a group by key", () =>
    Effect.gen(function* test() {
      expect(
        yield* call("/1/groups/find/?group_type_index=1&group_key=p-1"),
      ).toMatchObject({
        status: 200,
        body: { group_key: "p-1", notebook: null },
      });
      expect((yield* call("/1/groups/find/?group_type_index=1")).status).toBe(
        400,
      );
      expect(
        (yield* call("/1/groups/find/?group_type_index=0&group_key=p-1"))
          .status,
      ).toBe(404);
    }),
  );

  it.effect("finds a key sent with a stray percent sign", () =>
    Effect.gen(function* test() {
      yield* write([identify("team", "50% off", {}, "2026-12-07T09:00:00Z")]);
      expect(
        yield* call("/1/groups/find/?group_type_index=2&group_key=50%%20off"),
      ).toMatchObject({ status: 200, body: { group_key: "50% off" } });
    }),
  );

  it.effect(
    "lists a group's creation in whole seconds and finds it to the microsecond, as PostHog does",
    () =>
      Effect.gen(function* test() {
        yield* query(
          "update groups set created_at = '2026-12-09T19:09:27.638Z' where group_key = 'org-2'",
        );
        expect(
          yield* call("/1/groups/?group_type_index=0&group_key=org-2"),
        ).toMatchObject({
          body: { results: [{ created_at: "2026-12-09T19:09:27Z" }] },
        });
        expect(
          yield* call(
            "/1/groups/find/?group_type_index=0&group_key=org-2&skip_create_notebook=true",
          ),
        ).toMatchObject({
          status: 200,
          body: { created_at: "2026-12-09T19:09:27.638000Z", notebook: null },
        });
      }),
  );
});
