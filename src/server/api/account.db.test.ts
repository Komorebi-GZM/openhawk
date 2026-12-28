import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Predicate } from "effect";

import {
  addKey,
  ask,
  denied,
  query,
  resetAccountKeys,
} from "../testing/account-keys.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { ORG_ID, signedIn } from "../testing/users.ts";

const ONE = {
  id: 1,
  organization: ORG_ID,
  project_id: 1,
  api_token: "phc_one",
  name: "one",
};
const TWO = { ...ONE, id: 2, project_id: 2, api_token: "phc_two", name: "two" };
const ORGANIZATION = { id: ORG_ID, name: "Acme", membership_level: 1 };
const TEAM = {
  organization: ORG_ID,
  completed_snippet_onboarding: false,
  has_completed_onboarding_for: null,
  ingested_event: false,
  is_demo: false,
  timezone: "UTC",
  access_control: false,
  project_group: null,
};

beforeEach(() => resetAccountKeys);

const membersUnavailable = (path: string) =>
  Effect.map(
    app.call(
      `/api${path}`,
      {},
      {
        database: adminLayer,
        user: signedIn("mo", "member"),
        members: "unavailable",
      },
    ),
    ({ status, body }) => ({ status, body }),
  );

const routeLayer = Layer.merge(adminLayer, app.testApp);

layer(routeLayer, { excludeTestServices: true })("/api/users/@me/", (it) => {
  it.effect("describes the member behind a key or a session", () =>
    Effect.gen(function* test() {
      const expected = {
        uuid: "mo",
        distinct_id: "mo",
        email: "mo@example.com",
        first_name: "Name mo",
        last_name: "",
        team: ONE,
        organization: {
          ...ORGANIZATION,
          teams: [ONE, TWO],
          projects: [
            { id: 1, organization_id: ORG_ID, name: "one" },
            { id: 2, organization_id: ORG_ID, name: "two" },
          ],
        },
        organizations: [ORGANIZATION],
      };
      expect(yield* ask("/users/@me/", { key: "phx_mo" })).toEqual({
        status: 200,
        body: expected,
      });
      expect(
        yield* ask("/users/@me", { user: signedIn("mo", "member") }),
      ).toEqual({
        status: 200,
        body: expected,
      });
      expect(yield* ask("/users/@me/", { key: "phx_mo_org" })).toEqual({
        status: 200,
        body: expected,
      });
    }),
  );

  it.effect(
    "shows a project-scoped key only its projects (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/user.py#L955-L1054)",
    () =>
      Effect.gen(function* test() {
        const only = (team: typeof ONE) => ({
          status: 200,
          body: {
            team,
            organization: {
              ...ORGANIZATION,
              teams: [team],
              projects: [
                { id: team.id, organization_id: ORG_ID, name: team.name },
              ],
            },
            organizations: [ORGANIZATION],
          },
        });
        expect(yield* ask("/users/@me/", { key: "phx_mo_one" })).toMatchObject(
          only(ONE),
        );
        expect(yield* ask("/users/@me/", { key: "phx_mo_two" })).toMatchObject(
          only(TWO),
        );
      }),
  );

  it.effect("finds a key's project past the first thousand", () =>
    Effect.gen(function* test() {
      yield* query(
        "insert into projects (token, name) select 'phc_' || n, 'p' || n from generate_series(3, 1001) as n",
      );
      yield* addKey(
        "phx_mo_late",
        "owner_id, owner_email, org_id, org_name, scoped_teams",
        `'mo', 'mo@example.com', '${ORG_ID}', 'Acme', '{1001}'`,
      );
      expect(yield* ask("/users/@me/", { key: "phx_mo_late" })).toMatchObject({
        status: 200,
        body: { team: { id: 1001 } },
      });
    }),
  );

  it.effect(
    "shows no organization or project to a key scoped away from them",
    () =>
      Effect.gen(function* test() {
        for (const key of ["phx_mo_elsewhere", "phx_mo_gone_project"]) {
          expect(yield* ask("/users/@me/", { key })).toMatchObject({
            status: 200,
            body: { team: null, organization: null, organizations: [] },
          });
        }
      }),
  );

  it.effect(
    "keeps a key scoped to another organization out of this one's projects (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/permissions.py#L1284-L1295)",
    () =>
      Effect.gen(function* test() {
        const refused = denied(
          `API key does not have access to the requested organization: ID ${ORG_ID}.`,
        );
        for (const path of [
          `/organizations/${ORG_ID}/projects/`,
          `/organizations/${ORG_ID}/projects/1/`,
          `/organizations/@current/projects/1/`,
        ]) {
          expect(yield* ask(path, { key: "phx_mo_elsewhere" })).toEqual(
            refused,
          );
        }
        expect(
          yield* ask("/organizations/@current/projects/1/", {
            key: "phx_mo_elsewhere",
            method: "DELETE",
          }),
        ).toEqual(refused);
        expect(
          yield* ask(`/organizations/${ORG_ID}/projects/1/`, {
            key: "phx_mo_org",
          }),
        ).toMatchObject({ status: 200 });
        const away = { key: "phx_mo_elsewhere" };
        expect(yield* ask("/projects/1/", away)).toMatchObject({ status: 404 });
        expect(
          yield* ask("/projects/1/", { ...away, method: "DELETE" }),
        ).toMatchObject({ status: 404 });
        expect(yield* ask("/projects/", away)).toMatchObject({
          status: 200,
          body: { count: 0, results: [] },
        });
        expect(yield* ask("/organizations/", away)).toMatchObject({
          status: 200,
          body: { count: 0, results: [] },
        });
      }),
  );

  it.effect("needs user:read", () =>
    Effect.gen(function* test() {
      expect(yield* ask("/users/@me/", { key: "phx_mo_ro" })).toEqual(
        denied("API key missing required scope 'user:read'"),
      );
      expect(yield* ask("/users/@me/")).toMatchObject({ status: 401 });
    }),
  );

  it.effect(
    "still answers for a key whose owner left, without the organization",
    () =>
      Effect.gen(function* test() {
        expect(yield* ask("/users/@me/", { key: "phx_gone" })).toEqual({
          status: 200,
          body: {
            uuid: "gone",
            distinct_id: "gone",
            email: "gone@example.com",
            first_name: "",
            last_name: "",
            team: null,
            organization: null,
            organizations: [],
          },
        });
      }),
  );
});

layer(routeLayer, { excludeTestServices: true })(
  "/api/organizations/",
  (it) => {
    it.effect("lists and shows the one organization, and its projects", () =>
      Effect.gen(function* test() {
        const page = yield* ask("/organizations/", { key: "phx_mo" });
        expect(page).toMatchObject({
          status: 200,
          body: { count: 1, next: null, previous: null },
        });
        const organization: unknown =
          Predicate.hasProperty(page.body, "results") &&
          Array.isArray(page.body.results)
            ? page.body.results[0]
            : undefined;
        expect(organization).toMatchObject({
          id: ORG_ID,
          name: "Acme",
          slug: "acme",
          membership_level: 1,
          member_count: 2,
          teams: [
            {
              ...TEAM,
              id: 1,
              project_id: 1,
              api_token: "phc_one",
              name: "one",
            },
            {
              ...TEAM,
              id: 2,
              project_id: 2,
              api_token: "phc_two",
              name: "two",
            },
          ],
          projects: [
            {
              id: 1,
              organization_id: ORG_ID,
              name: "one",
              logo_media_id: null,
            },
            {
              id: 2,
              organization_id: ORG_ID,
              name: "two",
              logo_media_id: null,
            },
          ],
        });
        for (const id of ["@current", ORG_ID]) {
          expect(
            yield* ask(`/organizations/${id}/`, { key: "phx_mo" }),
          ).toEqual({ status: 200, body: organization });
          expect(
            yield* ask(`/organizations/${id}/projects/`, { key: "phx_mo" }),
          ).toMatchObject({
            status: 200,
            body: {
              count: 2,
              next: null,
              previous: null,
              results: [
                { id: 1, name: "one", tags: [] },
                { id: 2, name: "two", tags: [] },
              ],
            },
          });
        }
        expect(
          (yield* ask("/organizations/@current/", { user: signedIn("olive") }))
            .body,
        ).toMatchObject({ membership_level: 15 });
      }),
    );

    it.effect("answers PostHog's errors", () =>
      Effect.gen(function* test() {
        expect(yield* ask("/organizations/other/", { key: "phx_mo" })).toEqual({
          status: 404,
          body: {
            type: "invalid_request",
            code: "not_found",
            detail: "Not found.",
            attr: null,
          },
        });
        expect(
          yield* ask("/organizations/other/", { key: "phx_mo_two" }),
        ).toMatchObject({
          status: 404,
        });
        for (const path of ["/organizations/", "/organizations/@current/"]) {
          expect(yield* ask(path, { key: "phx_mo_two" })).toEqual(
            denied(
              "API keys with scoped projects are only supported on project-based endpoints.",
            ),
          );
        }
        expect(yield* ask("/organizations/", { key: "phx_mo_ro" })).toEqual(
          denied("API key missing required scope 'organization:read'"),
        );
        expect(
          yield* ask("/organizations/", { key: "phx_gone" }),
        ).toMatchObject({
          status: 200,
          body: { count: 0, results: [] },
        });
      }),
    );

    it.effect("answer 500 when the members list can't be had", () =>
      Effect.gen(function* test() {
        for (const path of ["/organizations/@current/", "/users/@me/"]) {
          expect(yield* membersUnavailable(path)).toEqual({
            status: 500,
            body: {
              type: "server_error",
              code: "error",
              detail: "A server error occurred.",
              attr: null,
            },
          });
        }
      }),
    );
  },
);
