import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest } from "effect/http";

import { pickDateRange } from "./date-range.ts";
import { loaded } from "./loading.ts";
import {
  api,
  apiJson,
  capture,
  E2EProject,
  e2eProject,
  lakeRows,
  OPENHAWK_URL,
  newPage,
  poll,
  waitForStream,
} from "./openhawk.ts";
import { inPage, openShop, recorderStarted } from "./shop.ts";

const DAY = 24 * 60 * 60 * 1000;

class Seeded extends Context.Service<
  Seeded,
  { readonly browser: Playwright.Browser; readonly sessionId: string }
>()("openhawk/tests/Seeded") {}

const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    const playwright = yield* Playwright.Playwright;
    const browser = yield* playwright.launchScoped(chromium);
    const shop = yield* newPage.pipe(
      Effect.provideService(Playwright.Browser, browser),
    );
    yield* openShop(shop, "/", "array.full.js");
    yield* recorderStarted(shop);
    yield* shop.locator("#sign-in").click();
    yield* shop.locator("input[name=search]").fill("socks");
    yield* shop.locator("#check-out").click();
    const sessionId = yield* inPage(shop, "posthog.get_session_id()");
    yield* poll(api("/error_tracking/issues/"), ({ body }) => {
      expect(body).toMatchObject({ results: [{ name: "TypeError" }] });
    });
    yield* poll(api(`/session_recordings/${sessionId}`), ({ status }) => {
      expect(status).toBe(200);
    });
    const tenDaysAgo = new Date(Date.now() - 10 * DAY).toISOString();
    for (const visitor of ["old-1", "old-2", "old-3"]) {
      yield* capture("old_event", visitor, tenDaysAgo);
    }
    yield* poll(
      lakeRows("select count() as total from events where event = 'old_event'"),
      (found) => {
        expect(found).toEqual([{ total: 3 }]);
      },
    );
    yield* waitForStream((yield* E2EProject).id);
    return { browser, sessionId };
  }),
).pipe(Layer.provide(Playwright.layer));

const openApp = (path: string) =>
  Effect.gen(function* signedInPage() {
    const { browser } = yield* Seeded;
    const project = yield* E2EProject;
    const page = yield* newPage.pipe(
      Effect.provideService(Playwright.Browser, browser),
    );
    yield* page.goto(`${OPENHAWK_URL}/project/${project.id}${path}`);
    yield* page.use(loaded);
    return page;
  });

const readsPersons = (key: string) =>
  Effect.gen(function* personsStatus() {
    const project = yield* E2EProject;
    const response = yield* HttpClient.execute(
      HttpClientRequest.get(
        `${OPENHAWK_URL}/api/projects/${project.id}/persons/`,
      ).pipe(HttpClientRequest.bearerToken(key)),
    );
    return response.status;
  });

const DashboardTiles = Schema.Struct({
  results: Schema.Array(Schema.Struct({ id: Schema.Finite })),
});
const Dashboard = Schema.Struct({
  tiles: Schema.Array(
    Schema.Struct({ insight: Schema.Struct({ name: Schema.String }) }),
  ),
});

const EMPTY_TAB: Readonly<Record<string, string>> = {
  Active: "No active issues",
  Resolved: "No resolved issues",
  Ignored: "No ignored issues",
  All: "No issues in the last 7 days",
};

const panelNames = Effect.gen(function* dashboardPanels() {
  const { results } = yield* apiJson("/dashboards/", DashboardTiles);
  const first = results.at(0);
  if (first === undefined) {
    return [];
  }
  const { tiles } = yield* apiJson(`/dashboards/${first.id}/`, Dashboard);
  return tiles.map((tile) => tile.insight.name);
});

// https://github.com/Jobflow-io/effect-playwright/blob/37cd83a9f519e324ed7e76c4978a11303fa1e1f9/src/test.ts#L355-L360
test.describe(() => {
  test.layer(
    Layer.provideMerge(seeded, e2eProject("e2e-ui", { recording: true })),
  )((it) => {
    it.describe("the web UI, signed in through the dev gateway", () => {
      it.effect(
        "lands in a project from the home page and walks every page",
        () =>
          Effect.gen(function* run() {
            const { sessionId } = yield* Seeded;
            const project = yield* E2EProject;
            const page = yield* openApp("");
            yield* page.use(async (ui) => {
              await expect(
                ui.getByRole("heading", { name: "Dashboard" }),
              ).toBeVisible();
              await ui.goto(`${OPENHAWK_URL}/`);
              await expect(ui).toHaveURL(
                `${OPENHAWK_URL}/project/${project.id}`,
              );
              const nav = ui.getByRole("navigation", {
                name: "Main navigation",
              });
              const dashboard = ui.getByRole("main");
              await expect(
                dashboard.getByRole("heading", { name: "Dashboard" }),
              ).toBeVisible();
              const perDay = ui.getByRole("article", {
                name: "Events per day",
              });
              await expect(
                perDay
                  .locator(".recharts-line-dot, .recharts-line-curve")
                  .first(),
              ).toBeVisible();
              await expect(
                ui
                  .getByRole("article", { name: "Top events" })
                  .locator(".recharts-bar-rectangle path")
                  .first(),
              ).toBeVisible();
              await expect(
                ui
                  .getByRole("article", { name: "Open errors" })
                  .getByRole("cell", { name: "TypeError" }),
              ).toBeVisible();

              await nav.getByRole("link", { name: "People" }).click();
              await ui.getByRole("link", { name: "customer@e2e.test" }).click();
              await expect(
                ui.getByRole("heading", { name: "customer@e2e.test" }),
              ).toBeVisible();
              await expect(
                ui.getByRole("table", { name: "Events" }),
              ).toContainText("Pageview");

              await nav.getByRole("link", { name: "Errors" }).click();
              await ui.getByRole("link", { name: /TypeError/u }).click();
              await expect(ui.getByText("Stack trace")).toBeVisible();
              await expect(
                ui.getByText("Checkout total is undefined").first(),
              ).toBeVisible();
              await ui.getByRole("button", { name: "Resolve" }).click();
              await ui.getByRole("button", { name: "Reopen" }).click();
              await expect(
                ui.getByRole("button", { name: "Resolve" }),
              ).toBeVisible();

              await nav.getByRole("link", { name: "Recordings" }).click();
              await ui
                .getByRole("table", { name: "Recordings" })
                .getByRole("link")
                .first()
                .click();
              await expect(ui).toHaveURL(
                new RegExp(`/recordings/${sessionId}$`, "u"),
              );
              const player = ui.getByTestId("recording-player");
              const heading = player
                .frameLocator(".replayer-wrapper iframe")
                .getByRole("heading", { name: "E2E shop" });
              await expect(heading).toBeVisible();
              const frame = await player
                .getByTestId("replay-frame")
                .boundingBox();
              const shown = await heading.boundingBox();
              expect(
                frame !== null &&
                  shown !== null &&
                  shown.x >= frame.x &&
                  shown.y >= frame.y &&
                  shown.x + shown.width <= frame.x + frame.width &&
                  shown.y + shown.height <= frame.y + frame.height,
              ).toBe(true);
              const seek = ui.getByRole("slider", { name: "Seek" });
              await expect(seek).toHaveValue("0");
              await ui
                .getByRole("radiogroup", { name: "Speed" })
                .getByRole("radio", { name: "4x" })
                .click();
              await ui.getByRole("button", { name: "Play" }).click();
              await expect(seek).not.toHaveValue("0");
              await expect(
                ui.getByRole("button", { name: "Play" }),
              ).toBeVisible();
              await expect(
                ui.getByText("customer@e2e.test").first(),
              ).toBeVisible();

              await nav.getByRole("link", { name: "SQL" }).click();
              await ui
                .getByRole("textbox", { name: "SQL query" })
                .fill("select 41 + 1 as answer");
              await ui.getByRole("button", { name: "Run" }).click();
              await expect(ui.getByRole("cell", { name: "42" })).toBeVisible();
              await ui.getByRole("radio", { name: "JSON" }).click();
              await expect(ui.getByLabel("Results as JSON")).toContainText(
                '"answer": 42',
              );

              await ui.getByRole("link", { name: "Settings" }).click();
              await expect(
                ui.getByText(`posthog.init("${project.token}", {`).first(),
              ).toBeVisible();
              await expect(
                ui.getByText(`api_host: "${OPENHAWK_URL}",`).first(),
              ).toBeVisible();
            });
          }),
      );

      it.effect("adds charts from the library, ranges and removes them", () =>
        Effect.gen(function* run() {
          const page = yield* openApp("");
          yield* page.use(async (ui) => {
            await ui.getByRole("button", { name: "Add chart" }).click();
            const dialog = ui.getByRole("dialog");
            await dialog
              .getByRole("button", { name: /^Count of one event/u })
              .click();
            await dialog.getByRole("combobox", { name: "Event" }).click();
            await ui.getByRole("option", { name: "old_event" }).click();
            await dialog.getByRole("button", { name: "Add chart" }).click();
            const counted = ui.getByRole("article", {
              name: "old_event",
            });
            await expect(counted.getByText("3", { exact: true })).toBeVisible();

            await ui.getByRole("button", { name: "Add chart" }).click();
            await dialog
              .getByRole("button", { name: /^Unique users/u })
              .click();
            const added = ui.getByRole("article", { name: "Unique users" });
            await expect(added.locator(".recharts-surface")).toBeVisible();

            await pickDateRange(ui, "Last 7 days");
            await expect(counted.getByText("0", { exact: true })).toBeVisible();
            await pickDateRange(ui, "Last 30 days");
            await expect(counted.getByText("3", { exact: true })).toBeVisible();

            await ui
              .getByRole("button", { name: "Options for Unique users" })
              .click();
            await ui.getByRole("menuitem", { name: "Remove chart" }).click();
            await ui
              .getByRole("dialog", { name: "Remove this chart?" })
              .getByRole("button", { name: "Remove" })
              .click();
            await expect(added).toHaveCount(0);
            await ui.reload();
            await expect(
              ui.getByRole("article", { name: "Events per day" }),
            ).toBeVisible();
            await expect(added).toHaveCount(0);
          });
          expect(yield* panelNames).toEqual([
            "Events per day",
            "Top events",
            "Open errors",
            "old_event",
          ]);
        }),
      );

      it.effect(
        "moves an issue between the Active, Resolved and Ignored tabs",
        () =>
          Effect.gen(function* run() {
            const page = yield* openApp("/errors");
            yield* page.use(async (ui) => {
              const issue = ui
                .getByRole("table", { name: "Issues" })
                .getByRole("link", { name: /TypeError/u });
              const tab = (name: string) =>
                ui
                  .getByRole("radiogroup", { name: "Status" })
                  .getByRole("radio", { name, exact: true });
              const listed = async (
                where: readonly (readonly [string, number])[],
              ): Promise<void> => {
                const [first, ...rest] = where;
                if (first === undefined) {
                  return;
                }
                const [name, count] = first;
                await tab(name).click();
                await expect(tab(name)).toHaveAttribute("aria-checked", "true");
                await expect(
                  count === 0 ? ui.getByText(EMPTY_TAB[name] ?? "") : issue,
                ).toBeVisible();
                await expect(issue).toHaveCount(count);
                await listed(rest);
              };
              const change = async (from: string, action: string) => {
                await tab(from).click();
                await expect(tab(from)).toHaveAttribute("aria-checked", "true");
                await issue.click();
                await ui
                  .getByRole("button", { name: action, exact: true })
                  .click();
                await expect(
                  ui.getByRole("button", {
                    name: action === "Reopen" ? "Resolve" : "Reopen",
                  }),
                ).toBeVisible();
                await ui
                  .getByRole("navigation", { name: "Main navigation" })
                  .getByRole("link", { name: "Errors" })
                  .click();
              };
              await listed([
                ["Active", 1],
                ["Resolved", 0],
                ["Ignored", 0],
                ["All", 1],
              ]);
              await change("Active", "Resolve");
              await listed([
                ["Active", 0],
                ["Resolved", 1],
                ["Ignored", 0],
                ["All", 1],
              ]);
              await change("Resolved", "Reopen");
              await listed([
                ["Active", 1],
                ["Resolved", 0],
                ["Ignored", 0],
              ]);
              await change("Active", "Ignore");
              await listed([
                ["Active", 0],
                ["Resolved", 0],
                ["Ignored", 1],
                ["All", 1],
              ]);
              await tab("Ignored").click();
              await issue.click();
              await ui.getByRole("button", { name: "Reopen" }).click();
              await expect(
                ui.getByRole("button", { name: "Resolve" }),
              ).toBeVisible();
            });
          }),
      );

      it.effect("creates a personal API key, shown once, then revokes it", () =>
        Effect.gen(function* run() {
          const page = yield* openApp("/settings");
          const value = yield* page.use(async (ui) => {
            await ui.getByRole("button", { name: "New key" }).click();
            const dialog = ui.getByRole("dialog");
            await dialog.getByLabel("Label").fill("E2E UI key");
            await dialog.getByRole("combobox", { name: "Preset" }).click();
            await ui.getByRole("option", { name: "Read-only access" }).click();
            await dialog.getByRole("button", { name: "Create key" }).click();
            const shown = ui.getByTestId("new-key-value");
            await expect(shown).toHaveText(/^phx_/u);
            const once = (await shown.textContent()) ?? "";
            await dialog.getByRole("button", { name: "Done" }).click();
            await expect(
              ui.getByRole("list", { name: "API keys" }),
            ).toContainText("E2E UI key");
            await expect(ui.getByText(once)).toHaveCount(0);
            const listed = await ui.request.get(
              `${OPENHAWK_URL}/api/personal_api_keys/`,
            );
            expect(listed.status()).toBe(200);
            expect(await listed.text()).not.toContain(once);
            return once;
          });
          expect(yield* readsPersons(value)).toBe(200);
          yield* page.use(async (ui) => {
            await ui.getByRole("button", { name: "Revoke E2E UI key" }).click();
            const dialog = ui.getByRole("dialog");
            await dialog.getByRole("button", { name: "Revoke" }).click();
            await expect(dialog).toHaveCount(0);
            await expect(
              ui.getByRole("button", { name: "Revoke E2E UI key" }),
            ).toHaveCount(0);
          });
          expect(yield* readsPersons(value)).toBe(401);
        }),
      );
    });
  });
});
