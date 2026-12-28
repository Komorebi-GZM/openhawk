import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import {
  ask,
  denied,
  query,
  resetAccountKeys,
} from "../testing/account-keys.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { ORG_ID } from "../testing/users.ts";

beforeEach(() => resetAccountKeys);

const routeLayer = Layer.merge(adminLayer, testApp);

layer(routeLayer, { excludeTestServices: true })(
  "a key scoped to organizations, on project-nested endpoints",
  (it) => {
    const awayFromOrg = denied(
      `API key does not have access to the requested organization: ID ${ORG_ID}.`,
    );
    const away = { key: "phx_mo_elsewhere" };

    it.effect(
      "keeps a key scoped to another organization from reading project-nested endpoints",
      () =>
        Effect.gen(function* test() {
          for (const path of [
            "/projects/1/persons/",
            "/projects/99/persons/",
            "/projects/@current/persons/",
            "/environments/1/persons/",
            "/projects/1/session_recordings/",
            "/projects/1/dashboards/",
            "/projects/1/insights/",
            "/projects/1/error_tracking/issues/",
          ]) {
            expect(yield* ask(path, away)).toEqual(awayFromOrg);
          }
        }),
    );

    it.effect(
      "keeps a key scoped to another organization from writing to project-nested endpoints",
      () =>
        Effect.gen(function* test() {
          expect(
            yield* ask("/projects/1/dashboards/", {
              ...away,
              method: "POST",
              body: { name: "kept out" },
            }),
          ).toEqual(awayFromOrg);
          expect(
            yield* ask("/projects/1/session_recordings/s1/", {
              ...away,
              method: "DELETE",
            }),
          ).toEqual(awayFromOrg);
          expect(
            yield* ask("/projects/1/query", {
              ...away,
              method: "POST",
              body: { query: { kind: "HogQLQuery", query: "select 1" } },
            }),
          ).toEqual(awayFromOrg);
          expect(
            yield* query<{ count: number }>(
              "select count(*)::int as count from dashboards",
            ),
          ).toEqual([{ count: 0 }]);
        }),
    );

    it.effect(
      "still lets keys for this organization, its projects or one project reach nested endpoints",
      () =>
        Effect.gen(function* test() {
          for (const key of ["phx_mo", "phx_mo_org", "phx_mo_one"]) {
            expect(yield* ask("/projects/1/persons/", { key })).toMatchObject({
              status: 200,
            });
          }
          expect(
            yield* ask("/projects/@current/persons/", { key: "phx_mo_org" }),
          ).toMatchObject({ status: 200 });
          expect(
            yield* ask("/projects/1/dashboards/", {
              key: "phx_mo_org",
              method: "POST",
              body: { name: "allowed" },
            }),
          ).toMatchObject({ status: 201 });
          expect(
            yield* ask("/projects/2/persons/", { key: "phx_mo_one" }),
          ).toEqual(
            denied(
              "API key does not have access to the requested project: ID 2.",
            ),
          );
        }),
    );
  },
);
