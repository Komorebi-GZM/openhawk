import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { adminLayer } from "../testing/admin-database.ts";
import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import {
  resetSentRows,
  sentRows,
  sentProperties,
} from "../testing/projected-stream.ts";
import { listed, ORG_ID } from "../testing/users.ts";

const TOKEN = "phc_posthog_project_token";

const bucket = memoryBucket();
const replays = bucketReplayStore(bucket);

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const send = (path: string, sent: Sent = {}) =>
  Effect.map(
    app.call(path, sent, {
      database: adminLayer,
      replays,
      members: [listed("olive", "owner"), listed("mo", "member")],
    }),
    ({ status, body }) => ({ status, body }),
  );

const patch = (project: number, key: string, body: unknown) =>
  send(`/api/projects/${project}/`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });

beforeEach(() =>
  Effect.gen(function* reset() {
    resetSentRows();
    yield* query(
      "truncate api_keys, basin_receipts, basin_retention, session_recordings, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, settings) values ('phc_one', 'one', jsonb_build_object('session_recording_opt_in', true)), ('phc_two', 'two', jsonb_build_object('session_recording_opt_in', true))",
    );
    for (const [secret, owner] of [
      ["phx_owner", "olive"],
      ["phx_member", "mo"],
    ] as const) {
      yield* query(
        `insert into api_keys (name, secret_hash, owner_id, org_id) values ('k', '${yield* hashedKey(secret)}', '${owner}', '${ORG_ID}')`,
      );
    }
  }).pipe(Effect.provide(adminLayer)),
);

const routeLayer = Layer.merge(adminLayer, app.testApp);

layer(routeLayer, { excludeTestServices: true })(
  "a project's PostHog token",
  (it) => {
    it.effect(
      "takes capture, replay, flags and config sent with a PostHog project token set as its api_token",
      () =>
        Effect.gen(function* test() {
          yield* query(`update projects set token = '${TOKEN}' where id = 2`);
          const capture = {
            event: "signup",
            distinct_id: "u1",
            properties: { token: TOKEN, $session_id: "s1" },
          };
          expect(
            (yield* send("/e/", {
              method: "POST",
              body: JSON.stringify(capture),
            })).status,
          ).toBe(200);
          expect(
            (yield* send("/s/", {
              method: "POST",
              body: JSON.stringify({
                ...capture,
                event: "$snapshot",
                properties: {
                  ...capture.properties,
                  $snapshot_data: [{ type: 4, timestamp: 1_796_000_000_000 }],
                },
              }),
            })).status,
          ).toBe(200);
          const events = yield* query<{ project_id: string }>(
            "select project_id::text from basin_receipts",
          );
          expect(events).toEqual([{ project_id: "2" }]);
          expect(
            yield* query(
              "select project_id::int, event, count::int as total from event_counts",
            ),
          ).toEqual([{ project_id: 2, event: "signup", total: 1 }]);
          const recordings = yield* query<{ project_id: string }>(
            "select project_id::text from session_recordings",
          );
          expect(recordings).toEqual([{ project_id: "2" }]);
          expect(
            [...bucket.objects.keys()].some((key) =>
              key.startsWith("p/2/s/s1/"),
            ),
          ).toBe(true);
          expect(
            (yield* send("/flags/?v=2", {
              method: "POST",
              body: JSON.stringify({ token: TOKEN, distinct_id: "u1" }),
            })).status,
          ).toBe(200);
          expect((yield* send(`/array/${TOKEN}/config`)).status).toBe(200);
          expect((yield* send(`/array/${TOKEN}/config.js`)).status).toBe(200);
        }),
    );

    it.effect(
      "sets api_token in a PATCH, takes events sent with it and drops the old token's",
      () =>
        Effect.gen(function* test() {
          const { status, body } = yield* patch(2, "phx_owner", {
            name: "renamed",
            api_token: TOKEN,
          });
          expect(status).toBe(200);
          expect(body).toMatchObject({ name: "renamed", api_token: TOKEN });
          const sendEvent = (token: string) =>
            send("/e/", {
              method: "POST",
              body: JSON.stringify({
                event: "signup",
                distinct_id: "u1",
                properties: { token },
              }),
            });
          expect((yield* sendEvent(TOKEN)).status).toBe(200);
          yield* sendEvent("phc_two");
          expect(
            yield* query("select project_id::text, event from basin_receipts"),
          ).toEqual([{ project_id: "2", event: "signup" }]);
          expect(
            sentRows.map((row) => ({
              project_id: String(row.project_id),
              token: sentProperties(row.properties)["token"],
            })),
          ).toEqual([{ project_id: "2", token: TOKEN }]);
          expect((yield* send(`/array/${TOKEN}/config`)).status).toBe(200);
          expect((yield* send("/array/phc_two/config")).status).not.toBe(200);
        }),
    );

    it.effect(
      "refuses a token another project has, even one being deleted",
      () =>
        Effect.gen(function* test() {
          const taken = {
            status: 400,
            body: {
              type: "validation_error",
              code: "unique",
              detail: "Another project already uses this token.",
              attr: "api_token",
            },
          };
          expect(
            yield* patch(2, "phx_owner", { api_token: "phc_one" }),
          ).toEqual(taken);
          yield* query("update projects set deleting_at = now() where id = 1");
          expect(
            yield* patch(2, "phx_owner", { api_token: "phc_one" }),
          ).toEqual(taken);
          expect(
            yield* query("select token from projects where id = 2"),
          ).toEqual([{ token: "phc_two" }]);
        }),
    );

    it.effect("refuses a token that is empty, misshapen or a secret key", () =>
      Effect.gen(function* test() {
        for (const [token, code] of [
          ["", "blank"],
          [null, "null"],
          ["phc with spaces", "invalid_input"],
          ["phc_<script>", "invalid_input"],
          ["phx_personal_api_key", "invalid_input"],
          ["phs_secret", "invalid_input"],
          ["pha_secret", "invalid_input"],
          ["phr_secret", "invalid_input"],
          ["phh_secret", "invalid_input"],
          ["phe_secret", "invalid_input"],
          ["phc_é", "invalid_input"],
          ["a".repeat(65), "max_length"],
        ] as const) {
          const { status, body } = yield* patch(2, "phx_owner", {
            api_token: token,
          });
          expect([token, status]).toEqual([token, 400]);
          expect(body).toMatchObject({ code, attr: "api_token" });
        }
        expect(yield* query("select token from projects where id = 2")).toEqual(
          [{ token: "phc_two" }],
        );
        const longest = `phc_${"a".repeat(60)}`;
        expect(
          yield* patch(2, "phx_owner", { api_token: longest }),
        ).toMatchObject({ status: 200, body: { api_token: longest } });
      }),
    );

    it.effect(
      "lets only an admin change the token, and anyone send it back unchanged",
      () =>
        Effect.gen(function* test() {
          expect(
            yield* patch(2, "phx_member", { api_token: TOKEN }),
          ).toMatchObject({
            status: 403,
            body: {
              detail:
                "Only project admins can modify these settings: api_token",
            },
          });
          expect(
            yield* patch(2, "phx_member", {
              api_token: "phc_two",
              completed_snippet_onboarding: true,
            }),
          ).toMatchObject({ status: 200, body: { api_token: "phc_two" } });
        }),
    );

    it.effect("mints a new project's token, whatever api_token it sends", () =>
      Effect.gen(function* test() {
        const { status, body } = yield* send("/api/projects/", {
          method: "POST",
          headers: { authorization: "Bearer phx_owner" },
          body: JSON.stringify({ name: "three", api_token: "phc_one" }),
        });
        expect(status).toBe(201);
        expect(body).toMatchObject({ name: "three" });
        expect(body).not.toMatchObject({ api_token: "phc_one" });
      }),
    );
  },
);
