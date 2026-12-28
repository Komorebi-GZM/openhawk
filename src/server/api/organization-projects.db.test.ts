import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Predicate } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import { listed, ORG_ID, signedIn } from "../testing/users.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const ask = (
  path: string,
  init: { readonly method?: Sent["method"]; readonly body?: unknown } = {},
) =>
  Effect.map(
    app.call(
      `/api${path}`,
      {
        method: init.method ?? "GET",
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      {
        database: adminLayer,
        user: signedIn("olive", "owner"),
        members: [listed("olive", "owner")],
      },
    ),
    ({ status, body }) => ({ status, body }),
  );

const names = (body: unknown): unknown =>
  Predicate.hasProperty(body, "results") && Array.isArray(body.results)
    ? body.results.map((project: unknown) =>
        Predicate.hasProperty(project, "name") ? project.name : undefined,
      )
    : body;

const PROJECTS = `/organizations/${ORG_ID}/projects/`;

const field = (body: unknown, name: string): unknown =>
  Predicate.isObject(body) ? body[name] : undefined;

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query("truncate api_keys, projects restart identity cascade");
    yield* query(
      `insert into projects (token, name, name_key, settings) values
        ('phc_one', 'Shop 100%', 'SHOP 100%', '{"tags": ["eu", "prod"]}'),
        ('phc_two', 'Shop staging', 'SHOP STAGING', '{"tags": ["eu"]}'),
        ('phc_three', 'Blog', 'BLOG', '{}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

const routeLayer = Layer.merge(adminLayer, app.testApp);

layer(routeLayer, { excludeTestServices: true })(
  "the organization's projects",
  (it) => {
    it.effect("filters by a name phrase and by tags, as PostHog does", () =>
      Effect.gen(function* test() {
        const listing = (params: string) =>
          Effect.map(ask(`${PROJECTS}?${params}`), ({ body }) => names(body));
        expect(yield* listing("search=SHOP")).toEqual([
          "Shop 100%",
          "Shop staging",
        ]);
        expect(yield* listing("search=shop%20s")).toEqual(["Shop staging"]);
        expect(yield* listing("search=%25")).toEqual(["Shop 100%"]);
        expect(yield* listing("tags=EU,prod")).toEqual(["Shop 100%"]);
        expect(yield* listing("tags=prod,eu&tags_match=any")).toEqual([
          "Shop 100%",
          "Shop staging",
        ]);
        expect(yield* listing("tags=%20,%20&tags_match=bogus")).toHaveLength(3);
        expect(yield* listing("tags_match=bogus")).toHaveLength(3);
        expect(yield* ask(`${PROJECTS}?tags=x&tags_match=bogus`)).toEqual({
          status: 400,
          body: {
            type: "validation_error",
            code: "invalid_input",
            detail: "Must be one of: all, any.",
            attr: "tags_match",
          },
        });
        const many = Array.from({ length: 21 }, (_unused, at) => `t${at}`);
        expect(yield* ask(`${PROJECTS}?tags=${many.join(",")}`)).toMatchObject({
          status: 400,
          body: {
            detail: "Filter by at most 20 tags at a time.",
            attr: "tags",
          },
        });
        expect(names((yield* ask("/projects/?search=blog")).body)).toEqual([
          "Blog",
        ]);
        expect(
          (yield* ask(`${PROJECTS}?search=shop&limit=1&offset=1`)).body,
        ).toMatchObject({
          count: 2,
          next: null,
          previous: `https://openhawk.test/api${PROJECTS}?search=shop&limit=1`,
        });
      }),
    );

    it.effect("pages the organization list as DRF does", () =>
      Effect.gen(function* test() {
        expect((yield* ask("/organizations/?offset=5")).body).toMatchObject({
          count: 1,
          next: null,
          previous: "https://openhawk.test/api/organizations/?limit=100",
          results: [],
        });
        expect((yield* ask("/organizations/?limit=0")).body).toMatchObject({
          count: 1,
          results: [{ id: ORG_ID }],
        });
      }),
    );

    it.effect(
      "creates, shows, updates and deletes a project under the organization",
      () =>
        Effect.gen(function* test() {
          const created = yield* ask(PROJECTS, {
            method: "POST",
            body: {
              name: "Docs",
              timezone: "Asia/Tokyo",
              api_token: "phc_mine",
            },
          });
          expect(created).toMatchObject({
            status: 201,
            body: { name: "Docs", timezone: "Asia/Tokyo" },
          });
          const path = `${PROJECTS}${String(field(created.body, "id"))}/`;
          expect(field(created.body, "api_token")).not.toBe("phc_mine");
          expect((yield* ask(path)).body).toEqual(created.body);
          expect(
            yield* ask(path, {
              method: "PATCH",
              body: { week_start_day: 0 },
            }),
          ).toMatchObject({ status: 200, body: { week_start_day: 0 } });
          expect(
            yield* ask(path, {
              method: "PUT",
              body: { week_start_day: 1 },
            }),
          ).toMatchObject({ status: 200, body: { week_start_day: 1 } });
          expect((yield* ask(path, { method: "DELETE" })).status).toBe(204);
          expect(
            (yield* ask("/organizations/elsewhere/projects/1/")).status,
          ).toBe(404);
          expect(
            (yield* ask(PROJECTS, { method: "POST", body: {} })).body,
          ).toMatchObject({ name: "Default project" });
          const again = yield* ask(PROJECTS, {
            method: "POST",
            body: { revenue_analytics_config: { base_currency: "EUR" } },
          });
          expect(again.body).toMatchObject({
            name: "Default project 2",
            revenue_analytics_config: { base_currency: "USD" },
          });
        }),
    );
  },
);

layer(routeLayer, { excludeTestServices: true })(
  "conversation settings",
  (it) => {
    it.effect(
      "drops integration-managed keys and merges the rest, as PostHog does (https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/api/team/conversations_settings.py#L33-L61)",
      () =>
        Effect.gen(function* test() {
          const path = `${PROJECTS}1/`;
          yield* ask(path, {
            method: "PATCH",
            body: { conversations_settings: { widget_enabled: true } },
          });
          const { body } = yield* ask(path, {
            method: "PATCH",
            body: {
              conversations_settings: {
                widget_color: "red",
                slack_bot_token: "xoxb-1",
              },
            },
          });
          expect(field(body, "conversations_settings")).toEqual({
            widget_enabled: true,
            widget_color: "red",
          });
        }),
    );
  },
);
