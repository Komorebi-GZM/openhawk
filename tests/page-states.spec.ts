import type { Page, Route } from "@playwright/test";
import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  apiJson,
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  waitForStream,
} from "./openhawk.ts";

const PROJECT = "e2e page states";
const TILE = "State metric";
const MISSING_ID = "00000000-0000-4000-8000-000000000000";
const PEOPLE_LIST = /\/api\/projects\/\d+\/persons\/?(?:\?.*)?$/u;
const SQL_PATH = /\/api\/projects\/\d+\/query$/u;
const LAYOUT_CHUNK = /project\.(?:\$|%24)projectId\.tsx\?.*tsr-split/u;
const UNAVAILABLE =
  "OpenHawk couldn't reach its database. Try again in a moment.";

const Dashboards = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.Finite })),
});

class Browser extends Context.Service<
  Browser,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/page-states/Browser") {}

const browser = Layer.effect(
  Browser,
  Effect.gen(function* launch() {
    const project = yield* E2EProject;
    yield* capture("$pageview", "states-user", new Date().toISOString());
    yield* waitForStream(project.id);
    const { results } = yield* apiJson("/dashboards/", Dashboards);
    yield* HttpClient.execute(
      HttpClientRequest.post(
        `${OPENHAWK_URL}/api/projects/${project.id}/insights`,
      ).pipe(
        HttpClientRequest.bearerToken(project.apiKey),
        HttpClientRequest.bodyJsonUnsafe({
          name: TILE,
          dashboards: results.map(({ id }) => id),
          query: {
            kind: "DataVisualizationNode",
            source: { kind: "HawkQLQuery", query: "select 5308 as n" },
          },
        }),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const onPage = (use: (ui: Page, home: string) => Promise<void>) =>
  Effect.gen(function* run() {
    const { browser: launched } = yield* Browser;
    const project = yield* E2EProject;
    const page = yield* newPage.pipe(
      Effect.provideService(Playwright.Browser, launched),
    );
    yield* page.use(async (ui) =>
      use(ui, `${OPENHAWK_URL}/project/${project.id}`),
    );
  });

const sidebar = (ui: Page) =>
  ui.getByRole("navigation", { name: "Main navigation" });

const fontSize = async (ui: Page, selector: string) =>
  ui
    .getByRole("main")
    .locator(selector)
    .first()
    .evaluate((element) => getComputedStyle(element).fontSize);

const MISSING_ITEMS = [
  {
    path: `/people/${MISSING_ID}`,
    title: "Person not found",
    area: "People",
    back: "Back to people",
    list: "/people",
  },
  {
    path: "/people/no-such-person-0000",
    title: "Person not found",
    area: "People",
    back: "Back to people",
    list: "/people",
  },
  {
    path: `/errors/${MISSING_ID}`,
    title: "Error not found",
    area: "Errors",
    back: "Back to errors",
    list: "/errors",
  },
  {
    path: `/recordings/${MISSING_ID}`,
    title: "Recording not found",
    area: "Recordings",
    back: "Back to recordings",
    list: "/recordings",
  },
];

test.describe(() => {
  test.layer(Layer.provideMerge(browser, e2eProject(PROJECT)))((it) => {
    for (const item of MISSING_ITEMS) {
      it.effect(
        `shows ${item.path} as not found inside the app, with the way back to ${item.area}`,
        () =>
          onPage(async (ui, home) => {
            await ui.goto(`${home}${item.path}`);
            await expect(
              ui.getByRole("heading", { level: 1, name: item.title }),
            ).toBeVisible();
            await expect(sidebar(ui)).toBeVisible();
            await expect(
              ui
                .getByRole("navigation", { name: "Breadcrumb" })
                .getByRole("link", { name: item.area }),
            ).toHaveAttribute("href", new URL(`${home}${item.list}`).pathname);
            await expect(
              ui.getByRole("main").getByRole("link", { name: item.back }),
            ).toHaveAttribute("href", new URL(`${home}${item.list}`).pathname);
            await expect(
              ui.getByRole("button", { name: "Try again" }),
            ).toHaveCount(0);
            await expect(ui.getByRole("main")).not.toContainText("/persons?");
          }),
      );
    }

    it.effect(
      "shows a project that doesn't exist with the user's projects",
      () =>
        onPage(async (ui, home) => {
          await ui.goto(`${OPENHAWK_URL}/project/987654321`);
          await expect(
            ui.getByRole("heading", { level: 1, name: "Project not found" }),
          ).toBeVisible();
          const projects = ui.getByRole("navigation", {
            name: "Your projects",
          });
          await projects.getByRole("link", { name: PROJECT }).click();
          await expect(ui).toHaveURL(home);
          await expect(sidebar(ui)).toBeVisible();
        }),
    );

    it.effect("shows an unknown address as a page that doesn't exist", () =>
      onPage(async (ui) => {
        await ui.goto(`${OPENHAWK_URL}/no-such-page`);
        await expect(
          ui.getByRole("heading", { level: 1, name: "Page not found" }),
        ).toBeVisible();
        await expect(
          ui.getByRole("link", { name: "Go to OpenHawk" }),
        ).toBeVisible();
      }),
    );

    it.effect(
      "says the database couldn't be reached in plain words when the server fails, and offers a retry",
      () =>
        onPage(async (ui, home) => {
          await ui.route(PEOPLE_LIST, async (route: Route) =>
            route.fulfill({
              status: 503,
              contentType: "text/html",
              body: "<html><body>Service Unavailable</body></html>",
            }),
          );
          await ui.goto(`${home}/people`);
          const message = ui.getByRole("main").getByText(UNAVAILABLE);
          await expect(message).toBeVisible();
          await expect(message).toHaveAttribute("title", "HTTP status 503");
          await expect(ui.getByRole("main")).not.toContainText("status 503");
          expect(await fontSize(ui, ".o-msg h3")).toBe("15px");
          expect(await fontSize(ui, ".o-msg p")).toBe("13px");
          await ui.unroute(PEOPLE_LIST);
          await ui.getByRole("button", { name: "Try again" }).click();
          await expect(ui.getByRole("main").getByText(UNAVAILABLE)).toHaveCount(
            0,
          );
          await expect(
            ui.getByRole("table", { name: "People" }).getByRole("link").first(),
          ).toBeVisible();
        }),
    );

    it.effect("offers no retry for a request the server refused", () =>
      onPage(async (ui, home) => {
        await ui.route(PEOPLE_LIST, async (route: Route) =>
          route.fulfill({
            status: 403,
            json: {
              type: "authentication_error",
              code: "permission_denied",
              detail: "You don't have access to the project.",
              attr: null,
            },
          }),
        );
        await ui.goto(`${home}/people`);
        await expect(
          ui
            .getByRole("main")
            .getByText("You don't have access to the project."),
        ).toBeVisible();
        await expect(ui.getByRole("button", { name: "Try again" })).toHaveCount(
          0,
        );
      }),
    );

    it.effect(
      "shows a chart's refused query without a retry that can't help",
      () =>
        onPage(async (ui, home) => {
          await ui.route(SQL_PATH, async (route: Route) =>
            route.fulfill({
              status: 400,
              json: {
                type: "validation_error",
                code: "invalid_input",
                detail: "Unknown column total.",
                attr: null,
              },
            }),
          );
          await ui.goto(home);
          const tile = ui.getByRole("article", { name: TILE });
          await expect(tile.getByText("Unknown column total.")).toBeVisible();
          await expect(
            tile.getByRole("button", { name: "Try again" }),
          ).toHaveCount(0);
        }),
    );

    it.effect("keeps the sidebar on screen while the app's code loads", () =>
      onPage(async (ui, home) => {
        let held = 0;
        const gate = Promise.withResolvers<void>();
        await ui.route(LAYOUT_CHUNK, async (route: Route) => {
          held += 1;
          await gate.promise;
          await route.continue();
        });
        const opened = ui.goto(`${home}/people`, { waitUntil: "commit" });
        try {
          await expect.poll(() => held, { timeout: 30_000 }).toBeGreaterThan(0);
          await expect(sidebar(ui)).toBeVisible();
          await expect(
            sidebar(ui).getByRole("link", { name: "People" }),
          ).toBeVisible();
        } finally {
          gate.resolve();
        }
        await opened;
        await expect(
          ui.getByRole("heading", { level: 1, name: "People" }),
        ).toBeVisible();
      }),
    );
  });
});
