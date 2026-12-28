import { Effect, FileSystem, Path, Schema } from "effect";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest } from "effect/http";

import { D1_PATH } from "../dev/d1-binding.ts";
import { cronOf } from "../src/stacks/cloudflare/jobs.ts";
import { portableSql } from "./database.ts";
import { WORKER_LOG } from "./endpoints.ts";
import {
  E2EProject,
  e2eProject,
  markedDeletingAnHourAgo,
  OPENHAWK_URL,
  parseJson,
  poll,
  rows,
  runCron,
} from "./openhawk.ts";

interface Call {
  readonly method?: "GET" | "POST" | "DELETE";
  readonly bearer?: string;
  readonly anonymous?: boolean;
  readonly body?: unknown;
}

const call = Effect.fn("call")(function* call(path: string, init: Call = {}) {
  const request = HttpClientRequest.make(init.method ?? "GET")(
    `${OPENHAWK_URL}${path}`,
  ).pipe(
    HttpClientRequest.setHeader("origin", OPENHAWK_URL),
    (each) =>
      init.bearer === undefined
        ? each
        : HttpClientRequest.bearerToken(each, init.bearer),
    (each) =>
      init.anonymous === true
        ? HttpClientRequest.setHeader(each, "x-everyapp-dev-anon", "1")
        : each,
    (each) =>
      init.body === undefined
        ? each
        : HttpClientRequest.bodyJsonUnsafe(each, init.body),
  );
  const response = yield* HttpClient.execute(request);
  const text = yield* response.text;
  const body: unknown = text === "" ? null : yield* parseJson(text);
  return { status: response.status, body };
});

const CreatedKey = Schema.Struct({ id: Schema.String, value: Schema.String });
const CreatedProject = Schema.Struct({
  id: Schema.Finite,
  api_token: Schema.String,
});

// https://github.com/Jobflow-io/effect-playwright/blob/37cd83a9f519e324ed7e76c4978a11303fa1e1f9/src/test.ts#L355-L360
test.describe(() => {
  test.layer(e2eProject("e2e"))((it) => {
    it.describe("the management API, signed in through EveryApp", () => {
      it.effect(
        "a member makes a personal API key, which then reads as that member",
        () =>
          Effect.gen(function* run() {
            const created = yield* call("/api/personal_api_keys/", {
              method: "POST",
              body: {
                label: "e2e",
                scopes: ["*"],
                scoped_teams: [],
                scoped_organizations: [],
              },
            });
            expect(created.status).toBe(201);
            const { id, value: key } = yield* Schema.decodeUnknownEffect(
              CreatedKey,
            )(created.body);
            expect(key).toMatch(/^phx_/u);

            const me = yield* call("/api/users/@me/", { bearer: key });
            expect(me.status).toBe(200);
            expect(me.body).toMatchObject({ distinct_id: expect.any(String) });

            const current = yield* call("/api/personal_api_keys/@current/", {
              bearer: key,
            });
            expect(current).toMatchObject({
              status: 200,
              body: { id, value: null },
            });

            const project = yield* E2EProject;
            const persons = yield* call(
              `/api/projects/${project.id}/persons/`,
              {
                bearer: key,
              },
            );
            expect(persons.status).toBe(200);

            expect(
              yield* call(`/api/personal_api_keys/${id}/`, {
                method: "DELETE",
              }),
            ).toEqual({ status: 204, body: null });
            expect(
              (yield* call("/api/users/@me/", { bearer: key })).status,
            ).toBe(401);
          }),
      );

      it.effect(
        "an epat_ token the Gateway turns into the member reaches the API",
        () =>
          Effect.gen(function* run() {
            const answer = yield* call("/api/personal_api_keys/", {
              bearer: "epat_e2e",
            });
            expect(answer.status).toBe(200);
            expect(Array.isArray(answer.body)).toBe(true);
          }),
      );

      it.effect(
        "an anonymous caller gets PostHog's 401, and an unknown path its 404",
        () =>
          Effect.gen(function* run() {
            expect(yield* call("/api/projects/", { anonymous: true })).toEqual({
              status: 401,
              body: {
                type: "authentication_error",
                code: "not_authenticated",
                detail: "Authentication credentials were not provided.",
                attr: null,
              },
            });
            expect(
              yield* call("/api/nope/", { anonymous: true }),
            ).toMatchObject({
              status: 404,
              body: { detail: "Endpoint not found." },
            });
          }),
      );

      it.effect("another website can't change the development database", () =>
        Effect.gen(function* run() {
          const { id } = yield* E2EProject;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const log = yield* fs.readFileString(
            yield* path.fromFileUrl(WORKER_LOG),
          );
          const app = /App port\s+(?<url>http:\S+)/u.exec(log)?.groups?.["url"];
          yield* HttpClient.execute(
            HttpClientRequest.post(new URL(D1_PATH, app)).pipe(
              HttpClientRequest.setHeader("origin", "https://other.test"),
              HttpClientRequest.bodyText(
                JSON.stringify({
                  as: "results",
                  statements: [
                    {
                      query: "update projects set name = ? where id = ?",
                      params: ["changed", id],
                    },
                  ],
                }),
              ),
            ),
          );
          expect((yield* call(`/api/projects/${id}/`)).body).toMatchObject({
            name: "e2e",
          });
        }),
      );

      it.effect(
        "an owner creates a project, and its deletion finishes in the scheduled job",
        () =>
          Effect.gen(function* run() {
            const created = yield* call("/api/projects/", {
              method: "POST",
              body: { name: "e2e-made" },
            });
            expect(created.status).toBe(201);
            const { id, api_token: token } = yield* Schema.decodeUnknownEffect(
              CreatedProject,
            )(created.body);
            expect(token).toMatch(/^phc_/u);

            expect(
              yield* call(`/api/projects/${id}/`, { method: "DELETE" }),
            ).toEqual({ status: 204, body: null });
            yield* runCron(cronOf("housekeeping"));
            const pending = yield* portableSql(
              `select id from projects where id = ${id} and deleting_at is not null`,
            );
            expect(pending).toHaveLength(1);
            yield* markedDeletingAnHourAgo(id);
            const purged = Effect.andThen(
              runCron(cronOf("housekeeping")),
              rows(
                Schema.Struct({ id: Schema.String }),
                portableSql(
                  `select cast(id as text) as id from projects where id = ${id}`,
                ),
              ),
            );
            yield* poll(purged, (left) => {
              expect(left).toEqual([]);
            });
          }),
      );
    });
  });
});
