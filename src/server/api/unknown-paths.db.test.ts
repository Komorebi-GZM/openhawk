import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";

const KEY = "phx_unknown_paths_key";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const send = (
  path: string,
  method: Sent["method"] = "GET",
  key: string | null = KEY,
) =>
  Effect.map(
    app.call(
      path,
      {
        method,
        ...(key === null
          ? {}
          : { headers: { authorization: `Bearer ${key}` } }),
      },
      { database: adminLayer },
    ),
    ({ status, body }) => ({ status, body }),
  );

const NOT_FOUND = {
  status: 404,
  body: {
    type: "invalid_request",
    code: "not_found",
    detail: "Endpoint not found.",
    attr: null,
  },
};

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query("truncate api_keys, projects restart identity cascade");
    yield* query(
      "insert into projects (token, name) values ('phc_shop', 'shop'), ('phc_other', 'other')",
    );
    yield* query(
      `insert into api_keys (owner_id, scoped_teams, name, secret_hash) values ('fixture-owner', ARRAY[1], 'ci', '${yield* hashedKey(KEY)}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "unknown API paths",
  (it) => {
    it.effect("answer PostHog's 404 whatever the key", () =>
      Effect.gen(function* test() {
        for (const key of [KEY, null, "phx_dummy"]) {
          for (const [path, method] of [
            ["/api/projects/1/query/nope", "POST"],
            ["/api/projects/1/sql/", "POST"],
            ["/api/projects/1/trusted_query/", "POST"],
            ["/api/projects/@current/session_recordings/s1/viewed", "GET"],
            ["/api/environments/1/feature_flags/local_evaluation/", "GET"],
            ["/api/projects/1/persons/a/b", "DELETE"],
            ["/api/projects/2/cohorts", "GET"],
            ["/api/schema/swagger-ui/", "GET"],
            ["/api/nope/", "GET"],
            ["/api/users/@me/nope/", "POST"],
          ] as const) {
            expect({ path, key, ...(yield* send(path, method, key)) }).toEqual({
              path,
              key,
              ...NOT_FOUND,
            });
          }
        }
      }),
    );

    it.effect("recognizes POST query and rejects an empty payload", () =>
      Effect.gen(function* test() {
        expect(yield* send("/api/projects/1/query", "POST")).toEqual({
          status: 400,
          body: {
            type: "validation_error",
            code: "invalid_input",
            detail: "JSON parse error.",
            attr: null,
          },
        });
      }),
    );

    it.effect("check the personal API key before a known path's 405", () =>
      Effect.gen(function* test() {
        expect(yield* send("/api/projects/1/query", "GET", null)).toEqual({
          status: 401,
          body: {
            type: "authentication_error",
            code: "not_authenticated",
            detail: "Authentication credentials were not provided.",
            attr: null,
          },
        });
        expect(
          yield* send("/api/projects/1/query", "GET", "phx_dummy"),
        ).toMatchObject({
          status: 401,
          body: { code: "authentication_failed" },
        });
        expect(yield* send("/api/projects/2/query", "GET")).toMatchObject({
          status: 403,
          body: { code: "permission_denied" },
        });
        expect(yield* send("/api/projects/1/query", "GET")).toMatchObject({
          status: 405,
        });
      }),
    );
  },
);
