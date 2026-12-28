import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import type { Sent, TestResources } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { listed, ORG_ID, signedIn } from "../testing/users.ts";
import { PersonalApiKey } from "./account-schemas.ts";

const decodeKey = Schema.decodeUnknownSync(PersonalApiKey);
const decodeKeys = Schema.decodeUnknownSync(Schema.Array(PersonalApiKey));

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const ALICE = signedIn("alice", "member");

interface Ask {
  readonly method?: Sent["method"];
  readonly key?: string;
  readonly user?: EveryAppUser;
  readonly body?: unknown;
  readonly members?: TestResources["members"];
}

const ask = (path: string, init: Ask = {}) =>
  Effect.map(
    app.call(
      `/api/personal_api_keys${path}`,
      {
        method: init.method ?? "GET",
        ...(init.key === undefined
          ? {}
          : { headers: { authorization: `Bearer ${init.key}` } }),
        ...(init.body === undefined || (init.method ?? "GET") === "GET"
          ? {}
          : { body: JSON.stringify(init.body) }),
      },
      {
        database: adminLayer,
        ...(init.user === undefined ? {} : { user: init.user }),
        members: init.members ?? [listed("alice", "member")],
      },
    ),
    ({ status, body }) => ({ status, body }),
  );

const VALID = {
  label: "ci",
  scopes: ["*"],
  scoped_teams: [],
  scoped_organizations: [],
};

const create = (body: unknown = VALID) =>
  Effect.map(ask("/", { method: "POST", user: ALICE, body }), (answer) => {
    const key = decodeKey(answer.body);
    return { ...answer, key, id: key.id, value: key.value ?? "" };
  });

const fieldError = (attr: string, code: string, detail: string) => ({
  status: 400,
  body: { type: "validation_error", code, detail, attr },
});

const NOT_FOR_KEYS = {
  status: 403,
  body: {
    type: "authentication_error",
    code: "permission_denied",
    detail: "This action does not support personal API key access",
    attr: null,
  },
};

const NOT_FOUND = {
  status: 404,
  body: {
    type: "invalid_request",
    code: "not_found",
    detail: "Not found.",
    attr: null,
  },
};

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query("truncate api_keys, projects restart identity cascade");
    yield* query(
      "insert into projects (token, name) values ('phc_one', 'one'), ('phc_two', 'two')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

const routeLayer = Layer.merge(adminLayer, app.testApp);

layer(routeLayer, { excludeTestServices: true })(
  "/api/personal_api_keys/",
  (it) => {
    it.effect(
      "creates a key that shows its secret once, then only masked",
      () =>
        Effect.gen(function* test() {
          const created = yield* create({
            ...VALID,
            scoped_teams: [2],
            scoped_organizations: [ORG_ID],
          });
          expect(created.status).toBe(201);
          expect(created.value).toMatch(/^phx_[\w-]{43}$/u);
          expect(created.key.last_rolled_at).toBeNull();
          expect(created.body).toEqual({
            id: created.id,
            label: "ci",
            description: null,
            value: created.value,
            mask_value: `phx_...${created.value.slice(-4)}`,
            created_at: created.key.created_at,
            last_used_at: null,
            scopes: ["*"],
            scoped_teams: [2],
            scoped_organizations: [ORG_ID],
            last_rolled_at: null,
            expires_at: null,
            user_distinct_id: "alice",
            current_organization_id: ORG_ID,
            current_team_id: 2,
          });
          const list = yield* ask("/", { user: ALICE });
          expect(list.status).toBe(200);
          expect(list.body).toEqual([{ ...created.key, value: null }]);
          expect(yield* ask(`/${created.id}/`, { user: ALICE })).toEqual({
            status: 200,
            body: { ...created.key, value: null },
          });
        }),
    );

    it.effect("lists a member's own keys, newest first", () =>
      Effect.gen(function* test() {
        const first = yield* create({ ...VALID, label: "first" });
        const second = yield* create({ ...VALID, label: "second" });
        const answer = yield* ask("/", { user: ALICE });
        expect(decodeKeys(answer.body).map((key) => key.id)).toEqual([
          second.id,
          first.id,
        ]);
        expect((yield* ask("/", { user: signedIn("bob") })).body).toEqual([]);
        expect(yield* ask(`/${first.id}/`, { user: signedIn("bob") })).toEqual(
          NOT_FOUND,
        );
      }),
    );

    it.effect("checks a new key's fields as PostHog does", () =>
      Effect.gen(function* test() {
        expect(
          yield* ask("/", { method: "POST", user: ALICE, body: {} }),
        ).toEqual(fieldError("label", "required", "This field is required."));
        expect(
          yield* ask("/", {
            method: "POST",
            user: ALICE,
            body: { label: "x" },
          }),
        ).toEqual(fieldError("scopes", "required", "This field is required."));
        expect(
          yield* ask("/", {
            method: "POST",
            user: ALICE,
            body: { ...VALID, scopes: [] },
          }),
        ).toEqual(fieldError("scopes", "empty", "This list may not be empty."));
        expect(
          yield* ask("/", {
            method: "POST",
            user: ALICE,
            body: { ...VALID, scopes: ["nope:read"] },
          }),
        ).toEqual(
          fieldError("scopes", "invalid_input", "Invalid scope: nope:read"),
        );
        expect(
          yield* ask("/", {
            method: "POST",
            user: ALICE,
            body: { ...VALID, scopes: ["clickhouse_test_cluster_perf:read"] },
          }),
        ).toEqual(
          fieldError(
            "scopes",
            "invalid_input",
            "Invalid scope: clickhouse_test_cluster_perf:read",
          ),
        );
        for (const [scope, shown] of [
          ["action:read:x", "action:read:x"],
          ["action:", "action:"],
          [":read", ":read"],
          ["action:delete", "action:delete"],
          ["*:read", "*:read"],
          ["Action:read", "Action:read"],
          [5, "5"],
          [null, "null"],
        ] as const) {
          expect(
            yield* ask("/", {
              method: "POST",
              user: ALICE,
              body: { ...VALID, scopes: [scope] },
            }),
          ).toEqual(
            fieldError("scopes", "invalid_input", `Invalid scope: ${shown}`),
          );
        }
        expect(
          (yield* create({
            ...VALID,
            scopes: ["llm_analytics:read", "feature_flag:write"],
          })).status,
        ).toBe(201);
        expect(
          yield* ask("/", {
            method: "POST",
            user: ALICE,
            body: { ...VALID, label: "x".repeat(41) },
          }),
        ).toEqual(
          fieldError(
            "label",
            "max_length",
            "Ensure this field has no more than 40 characters.",
          ),
        );
        expect(
          yield* ask("/", {
            method: "POST",
            user: ALICE,
            body: { ...VALID, scoped_teams: [9] },
          }),
        ).toEqual(
          fieldError(
            "scoped_teams",
            "invalid_input",
            "You must be a member of all teams that you are scoping the key to.",
          ),
        );
        expect(
          yield* ask("/", {
            method: "POST",
            user: ALICE,
            body: { label: "x", scopes: ["*"] },
          }),
        ).toEqual(
          fieldError("scoped_teams", "required", "This field is required."),
        );
        expect(
          yield* ask("/", {
            method: "POST",
            user: ALICE,
            body: { label: "x", scopes: ["*"], scoped_teams: [] },
          }),
        ).toEqual(
          fieldError(
            "scoped_organizations",
            "required",
            "This field is required.",
          ),
        );
      }),
    );

    it.effect("allows ten keys per member, as PostHog does", () =>
      Effect.gen(function* test() {
        for (let index = 0; index < 10; index += 1) {
          expect((yield* create()).status).toBe(201);
        }
        expect(
          yield* ask("/", { method: "POST", user: ALICE, body: VALID }),
        ).toMatchObject({
          status: 400,
          body: {
            detail:
              "You can only have 10 personal API keys. Remove an existing key before creating a new one.",
          },
        });
      }),
    );

    it.effect("updates, rolls and deletes a key", () =>
      Effect.gen(function* test() {
        const created = yield* create();
        expect(
          yield* ask(`/${created.id}/`, {
            method: "PATCH",
            user: ALICE,
            body: { label: "renamed", scopes: ["person:read"] },
          }),
        ).toMatchObject({
          status: 200,
          body: { label: "renamed", scopes: ["person:read"], value: null },
        });
        expect(
          yield* ask(`/${created.id}/`, {
            method: "PUT",
            user: ALICE,
            body: {
              label: "renamed",
              scopes: ["*"],
              scoped_teams: [],
              scoped_organizations: [],
            },
          }),
        ).toMatchObject({ status: 200, body: { scopes: ["*"] } });
        const rolled = yield* ask(`/${created.id}/roll/`, {
          method: "POST",
          user: ALICE,
        });
        const value = decodeKey(rolled.body).value ?? "";
        expect(rolled.status).toBe(200);
        expect(decodeKey(rolled.body).last_rolled_at).not.toBeNull();
        expect(value).not.toBe(created.value);
        expect(rolled.body).toMatchObject({
          id: created.id,
          mask_value: `phx_...${value.slice(-4)}`,
        });
        expect((yield* ask("/@current/", { key: created.value })).status).toBe(
          401,
        );
        expect((yield* ask("/@current/", { key: value })).status).toBe(200);
        expect(
          yield* ask(`/${created.id}/`, { method: "DELETE", user: ALICE }),
        ).toEqual({ status: 204, body: null });
        expect(
          yield* ask(`/${created.id}/`, { method: "DELETE", user: ALICE }),
        ).toEqual(NOT_FOUND);
        expect((yield* ask("/@current/", { key: value })).status).toBe(401);
      }),
    );

    it.effect("lets a key look only itself up, as PostHog does", () =>
      Effect.gen(function* test() {
        const mine = yield* create();
        const other = yield* create();
        for (const path of ["/@current/", "/@current", `/${mine.id}/`]) {
          expect(yield* ask(path, { key: mine.value })).toMatchObject({
            status: 200,
            body: { id: mine.id, value: null },
          });
        }
        expect(yield* ask(`/${other.id}/`, { key: mine.value })).toEqual(
          NOT_FOR_KEYS,
        );
        for (const [path, method] of [
          ["/", "GET"],
          ["/", "POST"],
          [`/${mine.id}/`, "PATCH"],
          [`/${mine.id}/`, "DELETE"],
          [`/${mine.id}/roll/`, "POST"],
        ] as const) {
          expect(
            yield* ask(path, { key: mine.value, method, body: VALID }),
          ).toEqual(NOT_FOR_KEYS);
        }
      }),
    );

    it.effect("refuses the key of someone who left the organization", () =>
      Effect.gen(function* test() {
        const mine = yield* create();
        for (const path of ["/@current/", `/${mine.id}/`]) {
          expect(
            yield* ask(path, { key: mine.value, members: [] }),
          ).toMatchObject({
            status: 401,
            body: { code: "authentication_failed" },
          });
        }
      }),
    );

    it.effect("asks for credentials first", () =>
      Effect.gen(function* test() {
        expect(yield* ask("/")).toMatchObject({
          status: 401,
          body: { code: "not_authenticated" },
        });
        expect(yield* ask("/@current/", { key: "phx_nope" })).toMatchObject({
          status: 401,
          body: { code: "authentication_failed" },
        });
      }),
    );
  },
);
