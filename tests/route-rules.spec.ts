import type { Page } from "@playwright/test";
import { Effect, Layer, Schema } from "effect";
import { expect, test } from "effect-playwright/test";

import { dialectSql, portableSql } from "./database.ts";
import { pickDateRange } from "./date-range.ts";
import { OTHER_DASHBOARD, openApp, seeded } from "./navigation-support.ts";
import { E2EProject, e2eProject, rows } from "./openhawk.ts";

const Created = Schema.Struct({ id: Schema.FiniteFromString });

const created = <Requires>(
  statement: Effect.Effect<readonly unknown[], unknown, Requires>,
) =>
  Effect.orDie(
    Effect.flatMap(rows(Created, statement), ([row]) =>
      Effect.fromNullishOr(row),
    ),
  );
const PERSON_DETAIL =
  /\/api\/projects\/\d+\/persons\/[^/?]+\/?(?<query>\?.*)?$/u;
const FIRST_PAINT = /\/api\/projects\/\d+(?:\/dashboards\b|\/?$)/u;
const MISSING = "00000000-0000-4000-8000-000000000000";

const scrollTop = async (ui: Page) =>
  ui.locator(".o-scroll").evaluate((each) => each.scrollTop);

const expectNotFound = (title: string) => async (ui: Page) => {
  await expect(
    ui.getByRole("heading", { level: 1, name: title }),
  ).toBeVisible();
  await expect(
    ui.getByRole("navigation", { name: "Main navigation" }),
  ).toBeVisible();
};

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      seeded,
      e2eProject("e2e-route-rules", { recording: true }),
    ),
  )((it) => {
    it.effect("drops a malformed dashboard id and requests no other", () =>
      Effect.gen(function* run() {
        const { page, network } = yield* openApp("?dashboard=abc");
        yield* page.use(async (ui) => {
          await expect(ui.getByTestId("panel").first()).toBeVisible();
          await network.quiet();
          expect(
            network.sent.filter((each) => each.includes("/dashboards/-1")),
          ).toEqual([]);
        });
      }),
    );

    for (const [path, title] of [
      [`/people/${MISSING}`, "Person not found"],
      [`/errors/${MISSING}`, "Error not found"],
      [`/recordings/${MISSING}`, "Recording not found"],
      [`/people/${MISSING}/more`, "Page not found"],
      ["/no-such-page", "Page not found"],
    ] as const) {
      it.effect(`shows the not-found page for ${path}`, () =>
        Effect.gen(function* run() {
          const { page } = yield* openApp(path);
          yield* page.use(expectNotFound(title));
        }),
      );
    }

    it.effect("renders the page shell and its loading UI on the server", () =>
      Effect.gen(function* run() {
        const { page, base } = yield* openApp("/people");
        yield* page.use(async (ui) => {
          const response = await ui.request.get(`${base}/people`);
          expect(response.status()).toBe(200);
          const html = await response.text();
          expect(html).toContain('class="o-ground"');
          expect(html).toContain('aria-busy="true"');
        });
      }),
    );

    it.effect("sends the dashboard's data with the first HTML", () =>
      Effect.gen(function* run() {
        const { page, base } = yield* openApp("/people");
        yield* page.use(async (ui) => {
          const response = await ui.request.get(base);
          expect(response.status()).toBe(200);
          expect(await response.text()).toContain(OTHER_DASHBOARD);
        });
      }),
    );

    it.effect(
      "shows the dashboard from the server's data without asking again",
      () =>
        Effect.gen(function* run() {
          const { page, network } = yield* openApp("");
          yield* page.use(async (ui) => {
            await expect(
              ui.getByRole("button", { name: "Dashboard", exact: true }),
            ).toBeVisible();
            await network.quiet();
            expect(
              network.sent.filter((sent) => FIRST_PAINT.test(sent)),
            ).toEqual([]);
          });
        }),
    );

    it.effect("keeps every page out of shared caches", () =>
      Effect.gen(function* run() {
        const { page, base } = yield* openApp("/people");
        const pages = [
          new URL("/", base).href,
          new URL("/no-such-page", base).href,
          base,
          `${base}/people`,
          `${base}/settings`,
          `${base}/no-such-page`,
        ];
        yield* page.use(async (ui) => {
          const sent = await Promise.all(
            pages.map(async (url) => {
              const response = await ui.request.get(url);
              return [url, response.headers()["cache-control"]];
            }),
          );
          expect(sent).toEqual(pages.map((url) => [url, "private, no-store"]));
        });
      }),
    );

    it.effect(
      "answers 500 with the route's error when the server can't load the dashboard, and loads it on retry",
      () =>
        Effect.gen(function* run() {
          const project = yield* E2EProject;
          const board = yield* created(
            portableSql(
              `insert into dashboards (project_id, name) values (${project.id}, 'Broken board') returning cast(id as text) as id`,
            ),
          );
          const insight = yield* created(
            portableSql(
              `insert into insights (project_id, short_id) values (${project.id}, 'brokenboard1') returning cast(id as text) as id`,
            ),
          );
          const tile = `insert into dashboard_tiles (project_id, dashboard_id, insight_id, layouts) values (${project.id}, ${board.id}, ${insight.id}`;
          yield* dialectSql({
            postgres: `${tile}, '{"sm": {"y": "broken"}}')`,
            d1: `${tile}, '{"sm": broken')`,
          });
          const { page, base } = yield* openApp(`?dashboard=${board.id}`);
          yield* page.use(async (ui) => {
            const response = await ui.request.get(
              `${base}?dashboard=${board.id}`,
            );
            expect(response.status()).toBe(500);
            expect(response.headers()["cache-control"]).toBe(
              "private, no-store",
            );
            await expect(
              ui.getByRole("heading", { name: "This page didn't load" }),
            ).toBeVisible();
          });
          yield* portableSql(
            `update dashboard_tiles set layouts = '{}' where dashboard_id = ${board.id}`,
          );
          yield* page.use(async (ui) => {
            await ui.getByRole("button", { name: "Try again" }).click();
            await expect(
              ui.getByRole("heading", { name: "Broken board" }),
            ).toBeVisible();
          });
        }).pipe(
          Effect.ensuring(
            Effect.orDie(
              portableSql(
                `update dashboards set deleted = true where name = 'Broken board'`,
              ),
            ),
          ),
        ),
    );

    it.effect(
      "keeps the date picker on an issue whose range is too long to read",
      () =>
        Effect.gen(function* run() {
          const { page } = yield* openApp("/errors");
          yield* page.use(async (ui) => {
            await ui.route(
              /\/error_tracking\/query\/issue\/?$/u,
              async (route) =>
                route.request().postData()?.includes("0001-01-01") === true
                  ? route.fulfill({
                      status: 400,
                      json: {
                        type: "validation_error",
                        code: "too_much_data",
                        detail: "Choose a shorter date range.",
                        attr: null,
                      },
                    })
                  : route.fallback(),
            );
            await ui.goto(`${ui.url()}/${MISSING}?range=all`);
            await expect(
              ui.getByText("Choose a shorter date range."),
            ).toBeVisible();
            await pickDateRange(ui, "Last 7 days");
            await expect(
              ui.getByText("This item doesn't exist. Check the link."),
            ).toBeVisible();
          });
        }),
    );

    it.effect("runs the loader again when a failed page is retried", () =>
      Effect.gen(function* run() {
        const { page } = yield* openApp("/people");
        yield* page.use(async (ui) => {
          await ui.route(PERSON_DETAIL, async (route) =>
            route.fulfill({ status: 503, body: "" }),
          );
          await ui
            .getByRole("table", { name: "People" })
            .getByRole("link")
            .first()
            .click();
          await expect(
            ui.getByRole("heading", { name: "This page didn't load" }),
          ).toBeVisible();
          await ui.unroute(PERSON_DETAIL);
          await ui.getByRole("button", { name: "Try again" }).click();
          await expect(ui.getByRole("table", { name: "Events" })).toBeVisible();
        });
      }),
    );

    it.effect(
      "scrolls the page to the top on a new page size, and back to where it was on back",
      () =>
        Effect.gen(function* run() {
          const { page, network } = yield* openApp("/people");
          yield* page.use(async (ui) => {
            const people = ui
              .getByRole("table", { name: "People" })
              .getByRole("link");
            await expect(people).toHaveCount(25);
            await ui.locator(".o-scroll").evaluate((each) => {
              each.scrollTo(0, each.scrollHeight);
            });
            await expect.poll(() => scrollTop(ui)).toBeGreaterThan(0);
            const scrolled = await scrollTop(ui);
            await ui.getByRole("combobox", { name: "Rows per page" }).click();
            const larger = ui.getByRole("option", { name: "50", exact: true });
            await larger.hover();
            await network.quiet();
            await larger.click();
            await expect(people).toHaveCount(30);
            await expect.poll(() => scrollTop(ui)).toBe(0);
            await ui.goBack();
            await expect(people).toHaveCount(25);
            await expect.poll(() => scrollTop(ui)).toBe(scrolled);
          });
        }),
    );
  });
});
