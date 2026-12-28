import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect, Layer, Schema } from "effect";
import { HttpMethod } from "effect/http";

import { adminLayer } from "../testing/admin-database.ts";
import type { Sent, TestResources } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { listed, signedIn } from "../testing/users.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

interface Ask {
  readonly method?: Sent["method"];
  readonly key?: string;
  readonly user?: EveryAppUser;
  readonly members?: TestResources["members"];
}

const ask = (path: string, init: Ask = {}) =>
  Effect.map(
    app.call(
      path,
      {
        method: init.method ?? "GET",
        ...(init.key === undefined
          ? {}
          : { headers: { authorization: `Bearer ${init.key}` } }),
      },
      {
        database: adminLayer,
        ...(init.user === undefined ? {} : { user: init.user }),
        members: init.members ?? [listed("alice"), listed("bob", "member")],
      },
    ),
    ({ status, body }) => ({ status, body }),
  );

const denied = (detail: string) => ({
  status: 403,
  body: {
    type: "authentication_error",
    code: "permission_denied",
    detail,
    attr: null,
  },
});

const addKey = (secret: string, columns: Readonly<Record<string, string>>) =>
  Effect.gen(function* insert() {
    const names = ["name", "secret_hash", ...Object.keys(columns)];
    const values = [
      "'test'",
      `'${yield* hashedKey(secret)}'`,
      ...Object.values(columns),
    ];
    yield* query(
      `insert into api_keys (${names.join(", ")}) values (${values.join(", ")})`,
    );
  });

const PERSONS = "/api/projects/1/persons/";

const PROJECT_NOT_FOUND = {
  status: 404,
  body: {
    type: "invalid_request",
    code: "not_found",
    detail: "Project not found.",
    attr: null,
  },
};

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query("truncate api_keys, projects restart identity cascade");
    yield* query(
      "insert into projects (token, name) values ('phc_one', 'one'), ('phc_two', 'two')",
    );
    yield* addKey("phx_alice", { owner_id: "'alice'" });
    yield* addKey("phx_alice_two", {
      owner_id: "'alice'",
      scoped_teams: "'{2}'",
    });
    yield* addKey("phx_alice_groups", {
      owner_id: "'alice'",
      scopes: "'{group:read}'",
    });
    yield* addKey("phx_alice_persons", {
      owner_id: "'alice'",
      scopes: "'{person:read}'",
    });
    yield* addKey("phx_alice_user", {
      owner_id: "'alice'",
      scopes: "'{user:read}'",
    });
    yield* addKey("phx_carol", { owner_id: "'carol'" });
  }).pipe(Effect.provide(adminLayer)),
);

const Document = Schema.Struct({
  paths: Schema.Record(
    Schema.String,
    Schema.Record(
      Schema.String,
      Schema.Struct({
        security: Schema.Tuple([
          Schema.Struct({ PersonalAPIKeyAuth: Schema.Tuple([Schema.String]) }),
        ]),
      }),
    ),
  ),
});

const routeLayer = Layer.merge(adminLayer, app.testApp);

layer(routeLayer, { excludeTestServices: true })(
  "who may call the API",
  (it) => {
    it.effect("a member signed in through EveryApp reaches every project", () =>
      Effect.gen(function* test() {
        for (const path of [
          PERSONS,
          "/api/projects/2/persons/",
          "/api/projects/@current/persons/",
        ]) {
          expect(
            (yield* ask(path, { user: signedIn("bob", "member") })).status,
          ).toBe(200);
        }
      }),
    );

    it.effect(
      "a key a member owns reaches every project, and nothing without a member or key",
      () =>
        Effect.gen(function* test() {
          expect((yield* ask(PERSONS, { key: "phx_alice" })).status).toBe(200);
          expect(
            (yield* ask("/api/projects/2/persons/", { key: "phx_alice" }))
              .status,
          ).toBe(200);
          expect(yield* ask(PERSONS)).toEqual({
            status: 401,
            body: {
              type: "authentication_error",
              code: "not_authenticated",
              detail: "Authentication credentials were not provided.",
              attr: null,
            },
          });
        }),
    );

    it.effect(
      "a key in the personal_api_key query parameter works as in the header",
      () =>
        Effect.gen(function* test() {
          expect(
            (yield* ask(`${PERSONS}?personal_api_key=phx_alice`)).status,
          ).toBe(200);
          expect(
            (yield* ask(`${PERSONS}?personal_api_key=phx_nope`)).status,
          ).toBe(401);
        }),
    );

    it.effect(
      "a key that doesn't check out is refused, even for a signed-in member",
      () =>
        Effect.gen(function* test() {
          expect(
            yield* ask(PERSONS, { key: "phx_nope", user: signedIn("alice") }),
          ).toEqual({
            status: 401,
            body: {
              type: "authentication_error",
              code: "authentication_failed",
              detail:
                "Personal API key found in request Authorization header is invalid.",
              attr: null,
            },
          });
        }),
    );

    it.effect(
      "a key whose owner left the organization reaches no project, as in PostHog",
      () =>
        Effect.gen(function* test() {
          expect(yield* ask(PERSONS, { key: "phx_carol" })).toEqual(
            denied("You don't have access to the project."),
          );
          expect(
            yield* ask("/api/projects/@current/persons/", { key: "phx_carol" }),
          ).toEqual(denied("You don't have access to the project."));
        }),
    );

    it.effect(
      "an owned key fails closed when the members list can't be had",
      () =>
        Effect.gen(function* test() {
          expect(
            yield* ask(PERSONS, { key: "phx_alice", members: "unavailable" }),
          ).toEqual({
            status: 500,
            body: {
              type: "server_error",
              code: "error",
              detail: "A server error occurred.",
              attr: null,
            },
          });
        }),
    );

    it.effect(
      "a key limited to projects reaches only those, with PostHog's message",
      () =>
        Effect.gen(function* test() {
          expect(yield* ask(PERSONS, { key: "phx_alice_two" })).toEqual(
            denied(
              "API key does not have access to the requested project: ID 1.",
            ),
          );
          expect(
            (yield* ask("/api/projects/2/persons/", { key: "phx_alice_two" }))
              .status,
          ).toBe(200);
          expect(
            (yield* ask("/api/projects/@current/persons/", {
              key: "phx_alice_two",
            })).status,
          ).toBe(200);
        }),
    );

    it.effect(
      "a key reaches only what its scopes allow, write allowing read",
      () =>
        Effect.gen(function* test() {
          expect(yield* ask(PERSONS, { key: "phx_alice_groups" })).toEqual(
            denied("API key missing required scope 'person:read'"),
          );
          expect(
            (yield* ask(PERSONS, { key: "phx_alice_persons" })).status,
          ).toBe(200);
          expect(
            yield* ask(`${PERSONS}0193f6d2-0000-7000-8000-00000000a001/`, {
              method: "DELETE",
              key: "phx_alice_persons",
            }),
          ).toEqual(denied("API key missing required scope 'person:write'"));
          expect(
            (yield* ask("/api/projects/1/groups_types/", {
              key: "phx_alice_groups",
            })).status,
          ).toBe(200);
        }),
    );

    it.effect(
      "every operation in the API's spec asks a key for the scope the spec names",
      () =>
        Effect.gen(function* test() {
          const { paths } = yield* Schema.decodeEffect(
            Schema.fromJsonString(Document),
          )((yield* app.call("/api/schema/")).text);
          const declared = Object.entries(paths).flatMap(([path, operations]) =>
            Object.entries(operations).flatMap(([name, { security }]) => {
              const method = name.toUpperCase();
              return HttpMethod.isHttpMethod(method)
                ? [{ path, method, scope: security[0].PersonalAPIKeyAuth[0] }]
                : [];
            }),
          );
          expect(declared.length).toBeGreaterThan(0);
          for (const { path, method, scope } of declared) {
            expect(
              yield* ask(path.replaceAll(/\{\w+\}/gu, "1"), {
                method,
                key: "phx_alice_user",
              }),
              `${method} ${path}`,
            ).toEqual(denied(`API key missing required scope '${scope}'`));
          }
        }),
    );

    it.effect(
      "a project that doesn't exist is not found, before the key's projects are checked",
      () =>
        Effect.gen(function* test() {
          for (const path of [
            "/api/projects/99999/persons/",
            "/api/projects/0/persons/",
            "/api/projects/abc/persons/",
          ]) {
            expect(yield* ask(path, { key: "phx_alice_two" })).toEqual(
              PROJECT_NOT_FOUND,
            );
          }
          expect(
            (yield* ask("/api/projects/99999/", { key: "phx_alice_two" })).body,
          ).toMatchObject({ detail: "Not found." });
          expect((yield* ask(PERSONS, { key: "phx_alice_two" })).status).toBe(
            403,
          );
        }),
    );

    it.effect("a project being deleted is out of reach", () =>
      Effect.gen(function* test() {
        yield* query("update projects set deleting_at = now() where id = 1");
        expect(yield* ask(PERSONS, { key: "phx_alice" })).toEqual(
          PROJECT_NOT_FOUND,
        );
        expect(
          (yield* ask("/api/projects/@current/persons/", { key: "phx_alice" }))
            .status,
        ).toBe(200);
      }),
    );

    it.effect(
      "a key's last use is written at most hourly, as PostHog does (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/auth.py#L411-L416)",
      () =>
        Effect.gen(function* test() {
          const lastUsed = Effect.map(
            query<{ readonly at: string | null }>(
              "select last_used_at::text as at from api_keys where owner_id = 'alice' and scopes = '{*}' and scoped_teams = '{}'",
            ),
            (rows) => rows[0]?.at ?? null,
          );
          expect(yield* lastUsed).toBeNull();
          yield* ask(PERSONS, { key: "phx_alice" });
          expect(yield* lastUsed).not.toBeNull();
          yield* query(
            "update api_keys set last_used_at = '2026-01-01T00:00:00Z' where owner_id = 'alice'",
          );
          yield* ask(PERSONS, { key: "phx_alice" });
          expect(yield* lastUsed).not.toBe("2026-01-01 00:00:00+00");
          yield* query(
            "update api_keys set last_used_at = now() - interval '30 minutes' where owner_id = 'alice'",
          );
          const before = yield* lastUsed;
          yield* ask(PERSONS, { key: "phx_alice" });
          expect(yield* lastUsed).toBe(before);
        }),
    );
  },
);
