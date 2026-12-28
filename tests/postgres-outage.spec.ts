import { Effect, Schema } from "effect";
import { expect, test } from "effect-playwright/test";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest } from "effect/http";
import { PostHog } from "posthog-node";

import { mintProjectToken } from "../src/server/api/projects.ts";
import {
  E2EProject,
  OPENHAWK_URL,
  api,
  capture,
  e2eProject,
  gate,
  lakeRows,
  literal,
  poll,
  postgresDown,
  scopedProject,
} from "./openhawk.ts";

const TOKEN_CACHE = "30 seconds";

const post = (path: string, body: unknown) =>
  HttpClient.execute(
    HttpClientRequest.post(`${OPENHAWK_URL}${path}`).pipe(
      HttpClientRequest.bodyJsonUnsafe(body),
    ),
  ).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (text) => ({ status: response.status, text })),
    ),
  );

const patch = (path: string, body: unknown) =>
  HttpClient.execute(
    HttpClientRequest.patch(`${OPENHAWK_URL}${path}`).pipe(
      HttpClientRequest.setHeader("origin", OPENHAWK_URL),
      HttpClientRequest.bodyJsonUnsafe(body),
    ),
  ).pipe(Effect.map((response) => response.status));

const remove = (path: string) =>
  HttpClient.execute(
    HttpClientRequest.delete(`${OPENHAWK_URL}${path}`).pipe(
      HttpClientRequest.setHeader("origin", OPENHAWK_URL),
    ),
  ).pipe(Effect.map((response) => response.status));

const get = (path: string) =>
  HttpClient.execute(HttpClientRequest.get(`${OPENHAWK_URL}${path}`)).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (text) => ({ status: response.status, text })),
    ),
  );

const StoredEvent = Schema.Struct({ event: Schema.String });

const storedEvents = (distinctId: string) =>
  Effect.flatMap(
    lakeRows(
      `select event from events where distinct_id = ${literal(distinctId)}`,
    ),
    Schema.decodeUnknownEffect(Schema.Array(StoredEvent)),
  );

const uuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());

test.describe(() => {
  test.describe.configure({ timeout: 240_000 });
  test.layer(e2eProject("postgres outage"))((it) => {
    it.effect(
      "capture, flags and config answer 200 while Postgres is down, and the events are there once it is back",
      () =>
        Effect.gen(function* run() {
          const project = yield* E2EProject;
          const visitor = `outage-${yield* uuid}`;
          const at = new Date().toISOString();
          yield* capture("before the outage", visitor, at);
          const unused = yield* scopedProject("created, never captured");
          const rotated = yield* scopedProject("rotated before the outage");
          expect(
            (yield* post("/e/", {
              api_key: rotated.token,
              event: "before the rotation",
              distinct_id: visitor,
              timestamp: at,
            })).status,
          ).toBe(200);
          expect(
            yield* patch(`/api/projects/${rotated.id}/`, {
              api_token: yield* mintProjectToken,
            }),
          ).toBe(200);
          const deleted = yield* scopedProject("deleted before the outage");
          expect(
            (yield* post("/e/", {
              api_key: deleted.token,
              event: "before the deletion",
              distinct_id: visitor,
              timestamp: at,
            })).status,
          ).toBe(200);
          expect(yield* remove(`/api/projects/${deleted.id}/`)).toBe(204);
          for (const gone of [rotated.token, deleted.token]) {
            expect(
              (yield* post("/flags/?v=2", {
                token: gone,
                distinct_id: visitor,
              })).status,
            ).toBe(401);
          }

          yield* postgresDown;
          expect((yield* api("/events/?limit=1")).status).toBe(503);
          yield* Effect.sleep(TOKEN_CACHE);

          const errors: unknown[] = [];
          const node = new PostHog(project.token, {
            host: OPENHAWK_URL,
            flushAt: 1,
            flushInterval: 0,
          });
          node.on("error", (error: unknown) => {
            errors.push(error);
          });
          node.capture({ distinctId: visitor, event: "posthog-node during" });
          yield* Effect.promise(() => node.shutdown());
          expect(errors).toEqual([]);

          expect(
            (yield* post("/e/", {
              api_key: project.token,
              event: "/e/ during",
              distinct_id: visitor,
              timestamp: at,
            })).status,
          ).toBe(200);
          expect(
            (yield* post("/batch/", {
              api_key: project.token,
              batch: [
                {
                  event: "/batch/ during",
                  distinct_id: visitor,
                  timestamp: at,
                },
              ],
            })).status,
          ).toBe(200);

          const flags = yield* post("/flags/?v=2&config=true", {
            token: project.token,
            distinct_id: visitor,
          });
          expect(flags.status).toBe(200);
          expect(JSON.parse(flags.text)).toMatchObject({ flags: {} });
          expect((yield* get(`/array/${project.token}/config`)).status).toBe(
            200,
          );

          expect(
            (yield* post("/e/", {
              api_key: unused.token,
              event: "never captured before",
              distinct_id: visitor,
              timestamp: at,
            })).status,
          ).toBe(503);

          expect(
            (yield* post("/e/", {
              api_key: rotated.token,
              event: "rotated away",
              distinct_id: visitor,
              timestamp: at,
            })).status,
          ).toBe(503);
          expect(
            (yield* post("/e/", {
              api_key: deleted.token,
              event: "deleted",
              distinct_id: visitor,
              timestamp: at,
            })).status,
          ).toBe(503);

          yield* gate("up");
          yield* poll(storedEvents(visitor), (stored) => {
            expect(stored.map((row) => row.event).toSorted()).toEqual([
              "/batch/ during",
              "/e/ during",
              "before the outage",
              "posthog-node during",
            ]);
          });
        }).pipe(Effect.scoped),
    );
  });
});
