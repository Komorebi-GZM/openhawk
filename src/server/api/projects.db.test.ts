import { expect } from "@effect/vitest";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect, Schema } from "effect";

import type * as app from "../testing/app.ts";
import { call, onEachDatabase, portableSql } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { addProject } from "../testing/projects.ts";
import { listed, ORG_ID, signedIn } from "../testing/users.ts";
import { ProjectPage } from "./account-schemas.ts";
import { ProjectDetail } from "./project-schemas.ts";

const decodeDetail = Schema.decodeUnknownSync(ProjectDetail);
const decodePage = Schema.decodeUnknownSync(ProjectPage);

const OWNER = signedIn("olive", "owner");
const MEMBER = signedIn("mo", "member");

interface Ask {
  readonly method?: app.Sent["method"];
  readonly key?: string;
  readonly user?: EveryAppUser;
  readonly body?: unknown;
}

const ask = (path: string, init: Ask = {}) =>
  Effect.map(
    call(
      `/api${path}`,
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
        ...(init.user === undefined ? {} : { user: init.user }),
        members: [listed("olive", "owner"), listed("mo", "member")],
      },
    ),
    ({ status, body }) => ({ status, body }),
  );

const listItem = (id: number, token: string, name: string) => ({
  id,
  organization: ORG_ID,
  project_id: id,
  api_token: token,
  name,
  completed_snippet_onboarding: false,
  has_completed_onboarding_for: null,
  ingested_event: false,
  is_demo: false,
  timezone: "UTC",
  access_control: false,
  tags: [],
});

const denied = (detail: string) => ({
  status: 403,
  body: {
    type: "authentication_error",
    code: "permission_denied",
    detail,
    attr: null,
  },
});

const NOT_FOUND = {
  status: 404,
  body: {
    type: "invalid_request",
    code: "not_found",
    detail: "Not found.",
    attr: null,
  },
};

const seed = Effect.gen(function* () {
  yield* addProject("phc_one", { name: "one" });
  yield* addProject("phc_two", { name: "two" });
  const olive = { ownerId: "olive", orgId: ORG_ID };
  yield* addKey("phx_owner", olive);
  yield* addKey("phx_member", { ...olive, ownerId: "mo" });
  yield* addKey("phx_read", { ...olive, scopes: ["project:read"] });
  yield* addKey("phx_two", { ...olive, scopedTeams: [2] });
});

onEachDatabase("/api/projects/", (it) => {
  it.effect("lists the organization's projects for a member or their key", () =>
    Effect.gen(function* test() {
      yield* seed;
      for (const init of [{ user: MEMBER }, { key: "phx_member" }]) {
        const answer = yield* ask("/projects/", init);
        expect(answer.status).toBe(200);
        expect(decodePage(answer.body)).toMatchObject({
          count: 2,
          next: null,
          previous: null,
          results: [
            listItem(1, "phc_one", "one"),
            listItem(2, "phc_two", "two"),
          ],
        });
      }
      const first = decodePage(
        (yield* ask("/projects/?limit=1", { user: MEMBER })).body,
      );
      expect(first.results.map((project) => project.id)).toEqual([1]);
      expect(first.next).toBe(
        "https://openhawk.test/api/projects/?limit=1&offset=1",
      );
    }),
  );

  it.effect(
    "refuses to list for a key limited to projects, as PostHog does",
    () =>
      Effect.gen(function* test() {
        yield* seed;
        expect(yield* ask("/projects/", { key: "phx_two" })).toEqual(
          denied(
            "API keys with scoped projects are only supported on project-based endpoints.",
          ),
        );
      }),
  );

  it.effect(
    "shows a project, at its id, @current or under /api/environments/",
    () =>
      Effect.gen(function* test() {
        yield* seed;
        const answer = yield* ask("/projects/1/", { key: "phx_member" });
        expect(answer.status).toBe(200);
        const detail = decodeDetail(answer.body);
        expect(detail).toMatchObject({
          id: 1,
          organization: ORG_ID,
          name: "one",
          project_id: 1,
          api_token: "phc_one",
          anonymize_ips: false,
          effective_membership_level: 1,
          user_access_level: "member",
        });
        expect(
          (yield* ask("/projects/@current/", { key: "phx_member" })).body,
        ).toEqual(answer.body);
        expect(
          (yield* ask("/environments/1/", { key: "phx_member" })).body,
        ).toEqual(answer.body);
        expect(
          decodeDetail(
            (yield* ask("/projects/@current", { key: "phx_two" })).body,
          ).id,
        ).toBe(2);
        expect(
          decodeDetail((yield* ask("/projects/1", { user: OWNER })).body),
        ).toMatchObject({
          effective_membership_level: 8,
          user_access_level: "admin",
        });
      }),
  );

  it.effect("answers PostHog's errors for a project out of reach", () =>
    Effect.gen(function* test() {
      yield* seed;
      expect(yield* ask("/projects/9/", { key: "phx_member" })).toEqual(
        NOT_FOUND,
      );
      expect(yield* ask("/projects/abc/", { key: "phx_member" })).toEqual({
        status: 400,
        body: {
          type: "validation_error",
          code: "invalid_input",
          detail: "Field 'id' expected a number but got 'abc'.",
          attr: null,
        },
      });
      expect(yield* ask("/projects/1/", { key: "phx_two" })).toEqual(
        denied("API key does not have access to the requested project: ID 1."),
      );
      expect(
        yield* ask("/projects/1/", {
          method: "PATCH",
          key: "phx_read",
          body: { name: "x" },
        }),
      ).toEqual(denied("API key missing required scope 'project:write'"));
      expect(yield* ask("/projects/")).toMatchObject({
        status: 401,
        body: { code: "not_authenticated" },
      });
    }),
  );

  it.effect("lets an owner or admin create a project with a new token", () =>
    Effect.gen(function* test() {
      yield* seed;
      expect(
        yield* ask("/projects/", { method: "POST", user: MEMBER, body: {} }),
      ).toEqual(
        denied(
          "You need to be an organization admin or above to create new projects.",
        ),
      );
      expect(
        yield* ask("/projects/", {
          method: "POST",
          key: "phx_two",
          body: {},
        }),
      ).toEqual(
        denied(
          "API keys with scoped projects are only supported on project-based endpoints.",
        ),
      );
      expect(
        yield* ask("/projects/", {
          method: "POST",
          user: OWNER,
          body: { name: "" },
        }),
      ).toEqual({
        status: 400,
        body: {
          type: "validation_error",
          code: "blank",
          detail: "This field may not be blank.",
          attr: "name",
        },
      });
      const unnamed = yield* ask("/projects/", {
        method: "POST",
        key: "phx_owner",
        body: {},
      });
      expect(unnamed.status).toBe(201);
      const created = decodeDetail(unnamed.body);
      expect(created).toMatchObject({ name: "Default project" });
      expect(created.api_token).toMatch(/^phc_[\w-]{43}$/u);
      expect(
        yield* portableSql(`
          select d.name, d.creation_mode as mode, d.created_by_email as by,
            i.name as insight
          from dashboards d
          join dashboard_tiles t on t.dashboard_id = d.id
          join insights i on i.id = t.insight_id
          where d.project_id = ${created.id}
          order by i.id
        `),
      ).toEqual(
        ["Events per day", "Top events", "Open errors"].map((insight) => ({
          name: "Dashboard",
          mode: "template",
          by: null,
          insight,
        })),
      );
      const named = yield* ask("/projects/", {
        method: "POST",
        user: OWNER,
        body: { name: "shop", anonymize_ips: true },
      });
      expect(decodeDetail(named.body)).toMatchObject({
        name: "shop",
        anonymize_ips: true,
      });
      const capture = yield* call(
        "/flags/?v=2",
        {
          method: "POST",
          body: JSON.stringify({
            token: created.api_token,
            distinct_id: "u1",
          }),
        },
        {},
      );
      expect(capture.status).toBe(200);
    }),
  );

  it.effect(
    "lets only an owner or admin rename a project or anonymize its IPs",
    () =>
      Effect.gen(function* test() {
        yield* seed;
        expect(
          yield* ask("/projects/1/", {
            method: "PATCH",
            key: "phx_member",
            body: { name: "renamed", anonymize_ips: true },
          }),
        ).toEqual(
          denied(
            "Only project admins can modify these settings: anonymize_ips, name",
          ),
        );
        expect(
          yield* ask("/projects/1/", {
            method: "PATCH",
            key: "phx_member",
            body: { name: "" },
          }),
        ).toMatchObject({
          status: 400,
          body: { code: "blank", attr: "name" },
        });
        expect(
          yield* ask("/projects/1/", {
            method: "PATCH",
            key: "phx_member",
            body: { api_token: "phc_one", unknown: 1 },
          }),
        ).toMatchObject({ status: 200, body: { api_token: "phc_one" } });
        expect(
          yield* ask("/projects/1/", {
            method: "PATCH",
            user: OWNER,
            body: { name: "renamed", anonymize_ips: true },
          }),
        ).toMatchObject({
          status: 200,
          body: { name: "renamed", anonymize_ips: true },
        });
      }),
  );

  it.effect(
    "deletes a project in the background, refusing its token at once",
    () =>
      Effect.gen(function* test() {
        yield* seed;
        expect(
          yield* ask("/projects/2/", { method: "DELETE", key: "phx_member" }),
        ).toEqual(
          denied("You don't have sufficient permissions in the project."),
        );
        expect(
          yield* ask("/projects/2/", { method: "DELETE", key: "phx_owner" }),
        ).toEqual({ status: 204, body: null });
        for (const init of [
          { method: "GET" },
          { method: "PATCH", body: { name: "renamed" } },
          { method: "DELETE" },
        ] as const) {
          expect(
            yield* ask("/projects/2/", { ...init, key: "phx_owner" }),
          ).toEqual(NOT_FOUND);
        }
        expect(
          yield* portableSql("select name from projects where id = 2"),
        ).toEqual([{ name: "two" }]);
        expect(
          decodePage((yield* ask("/projects/", { key: "phx_owner" })).body)
            .count,
        ).toBe(1);
        const flags = yield* call(
          "/flags/?v=2",
          {
            method: "POST",
            body: JSON.stringify({ token: "phc_two", distinct_id: "u1" }),
          },
          {},
        );
        expect(flags.status).toBe(401);
      }),
  );

  it.effect(
    "treats a key whose owner left as PostHog treats a user who left",
    () =>
      Effect.gen(function* test() {
        yield* seed;
        yield* addKey("phx_gone", { ownerId: "gone", orgId: ORG_ID });
        expect(yield* ask("/projects/", { key: "phx_gone" })).toEqual({
          status: 404,
          body: {
            type: "invalid_request",
            code: "not_found",
            detail: "You need to belong to an organization.",
            attr: null,
          },
        });
        expect(yield* ask("/projects/1/", { key: "phx_gone" })).toEqual(
          NOT_FOUND,
        );
      }),
  );
});
