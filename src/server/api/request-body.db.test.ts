import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { MAX_BODY_BYTES } from "../ingest/decode-body.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { testApp } from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { listed, signedIn } from "../testing/users.ts";

const FULL = "phx_bodies_full";
const NO_SCOPES = "phx_bodies_none";
const OTHER_PROJECT = "phx_bodies_other";
const UNSCOPED = "phx_bodies_unscoped";
const ISSUE = "0193f6d2-7c1e-7000-8000-0000000000e1";
const OWNER = signedIn("fixture-owner");

const ERRORS = "/api/projects/1/error_tracking";

const PROJECT_WRITES = [
  ["POST", "/api/projects/1/query/", "query:read", "json"],
  ["POST", "/api/projects/1/persons/bulk_delete/", "person:write", "json"],
  ["PATCH", `${ERRORS}/issues/${ISSUE}/`, "error_tracking:write", "issue"],
  ["PUT", `${ERRORS}/issues/${ISSUE}/`, "error_tracking:write", "issue"],
  ["POST", `${ERRORS}/releases/`, "error_tracking:write", "json"],
  [
    "POST",
    `${ERRORS}/symbol_sets/bulk_check_upload/`,
    "error_tracking:write",
    "json",
  ],
  [
    "POST",
    `${ERRORS}/symbol_sets/bulk_start_upload/`,
    "error_tracking:write",
    "json",
  ],
  [
    "POST",
    `${ERRORS}/symbol_sets/bulk_finish_upload/`,
    "error_tracking:write",
    "json",
  ],
  ["POST", "/api/projects/1/dashboards/", "dashboard:write", "json"],
  ["PATCH", "/api/projects/1/dashboards/1/", "dashboard:write", "json"],
  ["PUT", "/api/projects/1/dashboards/1/", "dashboard:write", "json"],
  ["POST", "/api/projects/1/insights/", "insight:write", "json"],
  ["PATCH", "/api/projects/1/insights/1/", "insight:write", "json"],
  ["PUT", "/api/projects/1/insights/1/", "insight:write", "json"],
] as const;

const ACCOUNT_WRITES = [
  ["POST", "/api/personal_api_keys/", null, "drf"],
  ["PATCH", "/api/personal_api_keys/1/", null, "drf"],
  ["PUT", "/api/personal_api_keys/1/", null, "drf"],
  ["POST", "/api/projects/", "project:write", "drf"],
  ["PATCH", "/api/projects/1/", "project:write", "drf"],
  ["PUT", "/api/projects/1/", "project:write", "drf"],
  ["POST", "/api/organizations/@current/projects/", "project:write", "drf"],
  ["PATCH", "/api/organizations/@current/projects/1/", "project:write", "drf"],
  ["PUT", "/api/organizations/@current/projects/1/", "project:write", "drf"],
] as const;

const WRITES = [...PROJECT_WRITES, ...ACCOUNT_WRITES];

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const seed = Effect.gen(function* () {
  yield* query(
    "truncate api_keys, projects, error_issues, dashboards, insights restart identity cascade",
  );
  yield* query(
    "insert into projects (token, name) values ('phc_bodies', 'bodies'), ('phc_other', 'other')",
  );
  for (const [key, scopes, teams] of [
    [FULL, "{*}", "{1}"],
    [NO_SCOPES, "{}", "{1}"],
    [OTHER_PROJECT, "{*}", "{2}"],
    [UNSCOPED, "{*}", "{}"],
  ] as const) {
    yield* query(
      `insert into api_keys (owner_id, org_id, scopes, scoped_teams, name, secret_hash) values ('fixture-owner', 'org_test', '${scopes}', '${teams}', 'key', '${yield* hashedKey(key)}')`,
    );
  }
  yield* query("insert into dashboards (project_id, name) values (1, 'D')");
  yield* query(
    "insert into insights (project_id, short_id, name) values (1, 'abc', 'I')",
  );
}).pipe(Effect.provide(adminLayer));

const allowed = (path: string) => {
  if (path.startsWith("/api/personal_api_keys")) {
    return null;
  }
  return path.startsWith("/api/projects/1/") && path !== "/api/projects/1/"
    ? FULL
    : UNSCOPED;
};

const send = (
  method: "PATCH" | "POST" | "PUT",
  path: string,
  body: BodyInit,
  {
    key,
    type = "application/json",
    user = null,
  }: {
    readonly key: string | null;
    readonly type?: string | null;
    readonly user?: typeof OWNER | null;
  },
) =>
  Effect.gen(function* () {
    const init: RequestInit & { readonly duplex: "half" } = {
      method,
      headers: {
        ...(type === null ? {} : { "content-type": type }),
        ...(key === null ? {} : { authorization: `Bearer ${key}` }),
      },
      body,
      duplex: "half",
    };
    const request = new Request(`${app.ORIGIN}${path}`, init);
    const response = yield* app.serve(request, {
      database: adminLayer,
      user,
      members: [listed("fixture-owner")],
    });
    return {
      read: request.bodyUsed,
      status: response.status,
      body: yield* Effect.promise(() => response.json()),
    };
  });

const sendAllowed = (
  method: "PATCH" | "POST" | "PUT",
  path: string,
  body: BodyInit,
  type?: string | null,
) => {
  const key = allowed(path);
  return send(method, path, body, {
    key,
    user: key === null ? OWNER : null,
    ...(type === undefined ? {} : { type }),
  });
};

const refused = (status: 401 | 403, code: string, detail: string) => ({
  read: false,
  status,
  body: { type: "authentication_error", code, detail, attr: null },
});

const parseError = (type: string, code: string) => ({
  read: true,
  status: 400,
  body: { type, code, detail: "JSON parse error.", attr: null },
});

const NOT_JSON = {
  json: parseError("validation_error", "invalid_input"),
  drf: parseError("validation_error", "parse_error"),
  issue: parseError("invalid_request", "parse_error"),
};

beforeEach(() => seed);

layer(Layer.merge(adminLayer, testApp), { excludeTestServices: true })(
  "request bodies",
  (it) => {
    it.effect.each(WRITES)(
      "%s %s checks the key and its scope before the body",
      ([method, path, scope]) =>
        Effect.gen(function* () {
          expect(yield* send(method, path, "{", { key: null })).toEqual(
            refused(
              401,
              "not_authenticated",
              "Authentication credentials were not provided.",
            ),
          );
          expect(
            yield* send(method, path, "{", { key: "phx_unknown" }),
          ).toEqual(
            refused(
              401,
              "authentication_failed",
              "Personal API key found in request Authorization header is invalid.",
            ),
          );
          expect(yield* send(method, path, "{", { key: NO_SCOPES })).toEqual(
            refused(
              403,
              "permission_denied",
              scope === null
                ? "This action does not support personal API key access"
                : `API key missing required scope '${scope}'`,
            ),
          );
        }),
    );

    it.effect.each(PROJECT_WRITES)(
      "%s %s checks the project before the body",
      ([method, path]) =>
        Effect.gen(function* () {
          expect(
            yield* send(method, path, "{", { key: OTHER_PROJECT }),
          ).toEqual(
            refused(
              403,
              "permission_denied",
              "API key does not have access to the requested project: ID 1.",
            ),
          );
        }),
    );

    it.effect.each(WRITES)(
      "%s %s answers 400 for a body that is not JSON",
      ([method, path, , reader]) =>
        Effect.gen(function* () {
          for (const body of ["{", '{"a": 1} x', "\u0000"]) {
            expect(yield* sendAllowed(method, path, body)).toEqual(
              NOT_JSON[reader],
            );
          }
        }),
    );

    it.effect.each([
      [
        "POST",
        "/api/projects/1/dashboards/",
        { name: "Sales" },
        { status: 201, body: { name: "Sales" } },
      ],
      [
        "POST",
        `${ERRORS}/releases/`,
        { version: "1.0.0", project: "shop" },
        { status: 201, body: { version: "1.0.0", project: "shop" } },
      ],
      [
        "PATCH",
        "/api/projects/1/",
        { name: "Renamed" },
        { status: 200, body: { id: 1, name: "Renamed" } },
      ],
      [
        "PATCH",
        `${ERRORS}/issues/${ISSUE}/`,
        { status: "bogus" },
        { status: 400, body: { code: "invalid_choice", attr: "status" } },
      ],
    ] as const)(
      "%s %s reads JSON whatever the content type says",
      ([method, path, fields, expected]) =>
        Effect.gen(function* () {
          for (const type of [
            "text/plain",
            "application/x-www-form-urlencoded",
            "application/vnd.unknown",
            null,
          ]) {
            yield* seed;
            const body = new TextEncoder().encode(JSON.stringify(fields));
            expect(
              yield* sendAllowed(method, path, body, type),
              String(type),
            ).toMatchObject(expected);
          }
        }),
    );

    it.effect.each([
      ["POST", "/api/projects/1/dashboards/", NOT_JSON.json],
      ["POST", `${ERRORS}/releases/`, NOT_JSON.json],
      [
        "PATCH",
        "/api/projects/1/",
        parseError("validation_error", "invalid_input"),
      ],
      ["PATCH", `${ERRORS}/issues/${ISSUE}/`, NOT_JSON.issue],
    ] as const)(
      "%s %s answers 400 when the body cannot be read",
      ([method, path, expected]) =>
        Effect.gen(function* () {
          const broken = new ReadableStream({
            pull: (controller) => {
              controller.error(new Error("connection reset"));
            },
          });
          expect(yield* sendAllowed(method, path, broken)).toEqual(expected);
        }),
    );

    it.effect.each(WRITES)(
      "%s %s answers 400 for a body over the limit",
      ([method, path]) =>
        Effect.gen(function* () {
          const body = JSON.stringify("x".repeat(MAX_BODY_BYTES));
          expect(yield* sendAllowed(method, path, body)).toEqual({
            read: true,
            status: 400,
            body: {
              type: "validation_error",
              code: "invalid_input",
              detail: "The request body is larger than 6291456 bytes.",
              attr: null,
            },
          });
        }),
    );

    it.effect("reads a body of exactly the limit", () =>
      Effect.gen(function* () {
        const body = '{"name": "Renamed"}'.padEnd(MAX_BODY_BYTES);
        expect(
          yield* sendAllowed("PATCH", "/api/projects/1/", body),
        ).toMatchObject({ status: 200, body: { name: "Renamed" } });
      }),
    );

    it.effect("stores a number too large for a double as null", () =>
      Effect.gen(function* () {
        expect(
          yield* sendAllowed(
            "PATCH",
            "/api/projects/1/insights/1/",
            '{"query": {"x": 1e999}}',
          ),
        ).toMatchObject({ status: 200, body: { query: { x: null } } });
      }),
    );

    it.effect("reads a blank project body as no fields", () =>
      Effect.gen(function* () {
        for (const body of ["", " \n\t"]) {
          expect(
            yield* sendAllowed("PATCH", "/api/projects/1/", body),
          ).toMatchObject({ status: 200, body: { id: 1, name: "bodies" } });
        }
      }),
    );
  },
);
