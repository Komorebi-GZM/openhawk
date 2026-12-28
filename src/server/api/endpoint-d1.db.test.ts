import { expect, it } from "@effect/vitest";
import { Context, Effect, Function, Option, Schema } from "effect";
import { HttpApi } from "effect/http-api";

import { call, testApp } from "../testing/app.ts";
import { failingD1 } from "../testing/databases.ts";
import { listed, signedIn } from "../testing/users.ts";
import { OpenHawkApi } from "./definition.ts";
import { ApiEnvelope, Interruptible } from "./envelope.ts";

const OWNER = signedIn("olive", "owner");
const ID = "0190a0a0-0000-7000-8000-000000000001";
const Method = Schema.Literals(["POST", "PUT", "PATCH", "DELETE"]);
const OVERLOADED =
  "D1_ERROR: D1 DB is overloaded. Requests queued for too long.";

it.live.each([
  [OVERLOADED, 503, "service_unavailable", "1"],
  ["D1_ERROR: Network connection lost.", 503, "service_unavailable", "1"],
  [
    "D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.",
    500,
    "error",
    undefined,
  ],
  ["D1_ERROR: no such table: api_keys: SQLITE_ERROR", 500, "error", undefined],
] as const)(
  "answers an API request that D1 fails with: %s",
  ([message, status, code, retryAfter]) =>
    Effect.gen(function* () {
      const { database } = yield* failingD1([message]);
      const answer = yield* call(
        "/api/projects/1/persons/",
        { headers: { authorization: "Bearer phx_test" } },
        { database },
      );
      expect(answer).toMatchObject({ status, body: { code } });
      expect(answer.headers["retry-after"]).toBe(retryAfter);
    }).pipe(Effect.provide(testApp)),
);

const WRITES = new Set<string>();
HttpApi.reflect(OpenHawkApi, {
  onGroup: Function.constVoid,
  onEndpoint: ({ endpoint: { annotations, method, middlewares, path } }) => {
    if (
      middlewares.has(ApiEnvelope) &&
      method !== "GET" &&
      Option.isNone(Context.getOption(annotations, Interruptible))
    ) {
      const sent = path.replace(/:id\b/u, ID).replaceAll(/:\w+/gu, "1");
      WRITES.add(`${method} ${sent}?token=test`);
    }
  },
});

it.live("never asks a client to repeat a write that D1 fails", () =>
  Effect.gen(function* () {
    const { database } = yield* failingD1(Array.from(WRITES, () => OVERLOADED));
    const answers = yield* Effect.forEach(WRITES, (route) =>
      Effect.gen(function* () {
        const [method = "", path = ""] = route.split(" ");
        const { headers, status } = yield* call(
          path,
          {
            method: yield* Schema.decodeUnknownEffect(Method)(method),
            headers: {
              authorization: "Bearer phx_test",
              "content-type": "application/json",
            },
            body: "{}",
          },
          { database },
        );
        return [route, status, headers["retry-after"]];
      }),
    );
    expect(answers.length).toBeGreaterThan(20);
    expect(answers).toEqual(
      Array.from(WRITES, (route) => [route, 500, undefined]),
    );
  }).pipe(Effect.provide(testApp)),
);

it.live.each([
  ["/api/projects/", {}, "projects", 5],
  [
    "/api/personal_api_keys/",
    { label: "ci", scopes: ["*"], scoped_teams: [], scoped_organizations: [] },
    "api_keys",
    3,
  ],
] as const)(
  "saves once and answers 500 when D1 fails after a POST to %s is saved",
  ([path, body, table, before]) =>
    Effect.gen(function* () {
      const { database, db } = yield* failingD1([
        ...Array.from<undefined>({ length: before }),
        OVERLOADED,
      ]);
      const answer = yield* call(
        path,
        { method: "POST", body: JSON.stringify(body) },
        { database, user: OWNER, members: [listed("olive", "owner")] },
      );
      const saved = yield* Effect.promise(() =>
        db.prepare(`select id from ${table}`).all(),
      );
      expect(saved.results).toHaveLength(1);
      expect(answer).toMatchObject({ status: 500, body: { code: "error" } });
      expect(answer.headers["retry-after"]).toBeUndefined();
    }).pipe(Effect.provide(testApp)),
);
