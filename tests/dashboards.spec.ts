import type { Page } from "@playwright/test";
import { Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import { markFirstEvent } from "./database.ts";
import {
  api,
  E2EProject,
  e2eProject,
  newPage,
  OPENHAWK_URL,
  scopedProject,
} from "./openhawk.ts";

const browser = Layer.effect(
  Playwright.Browser,
  Effect.gen(function* launch() {
    const playwright = yield* Playwright.Playwright;
    return yield* playwright.launchScoped(chromium);
  }),
).pipe(Layer.provide(Playwright.layer));

const ONE_DASHBOARD = /\/api\/projects\/\d+\/dashboards\/\d+\/?$/u;
const LONG = `Weekly numbers ${"for the whole company ".repeat(12)}`.trim();

const PROJECT_DETAIL = /\/api\/projects\/\d+\/?$/u;

const openEmpty = async (ui: Page, name: string, empty: string) => {
  await ui
    .getByRole("navigation")
    .getByRole("link", { name, exact: true })
    .click();
  await expect(ui.getByRole("heading", { name: empty })).toBeVisible();
};

const titled = (ui: Page, name: string) =>
  ui.getByRole("heading", { level: 1, name, exact: true });

const openMenu = async (ui: Page, title: string) => {
  await ui.getByRole("button", { name: title, exact: true }).click();
  return ui.getByRole("menu");
};

const removeChart = async (ui: Page, name: string) => {
  await ui.getByRole("button", { name: `Options for ${name}` }).click();
  await ui.getByRole("menuitem", { name: "Remove chart" }).click();
  await ui
    .getByRole("dialog", { name: "Remove this chart?" })
    .getByRole("button", { name: "Remove" })
    .click();
};

const renameTo = async (ui: Page, from: string, to: string) => {
  const menu = await openMenu(ui, from);
  await menu.getByRole("menuitem", { name: "Rename dashboard" }).click();
  const dialog = ui.getByRole("dialog", { name: "Rename dashboard" });
  await dialog.getByRole("textbox", { name: "Name" }).fill(to);
  await dialog.getByRole("button", { name: "Rename" }).click();
  await expect(dialog).toHaveCount(0);
};

const opened = Effect.gen(function* open() {
  const project = yield* E2EProject;
  yield* markFirstEvent(project.id);
  const page = yield* newPage;
  const home = `${OPENHAWK_URL}/project/${project.id}`;
  yield* page.goto(home);
  return { page, home };
});

test.describe(() => {
  test.layer(Layer.provideMerge(browser, e2eProject("e2e dashboards")))(
    (it) => {
      it.effect("creates, renames, switches and deletes dashboards", () =>
        Effect.gen(function* run() {
          const { page, home } = yield* opened;
          yield* page.use(async (ui) => {
            const only = await openMenu(ui, "Dashboard");
            await expect(only.getByRole("menuitemradio")).toHaveCount(1);
            await expect(
              only.getByRole("menuitem", { name: "Delete dashboard" }),
            ).toHaveCount(0);

            await only.getByRole("menuitem", { name: "New dashboard" }).click();
            const create = ui.getByRole("dialog", { name: "New dashboard" });
            await expect(
              create.getByRole("button", { name: "Create" }),
            ).toBeDisabled();
            await create.getByRole("textbox", { name: "Name" }).fill("Growth");
            await create.getByRole("button", { name: "Create" }).click();
            await expect(titled(ui, "Growth")).toBeVisible();
            await expect(ui).toHaveURL(/\?dashboard=\d+$/u);
            await expect(
              ui.getByRole("heading", { name: "No charts" }),
            ).toBeVisible();
            await ui.getByRole("button", { name: "Add chart" }).click();
            await ui.getByRole("button", { name: /^Events per day/u }).click();
            await expect(
              ui.getByRole("article", { name: "Events per day" }),
            ).toBeVisible();
            const growth = ui.url();

            const menu = await openMenu(ui, "Growth");
            await menu
              .getByRole("menuitem", { name: "Rename dashboard" })
              .click();
            const rename = ui.getByRole("dialog", { name: "Rename dashboard" });
            const name = rename.getByRole("textbox", { name: "Name" });
            await expect(name).toHaveValue("Growth");
            await ui.route(ONE_DASHBOARD, async (route) =>
              route.request().method() === "PATCH"
                ? route.fulfill({ status: 503, body: "" })
                : route.fallback(),
            );
            await name.fill("Sales");
            await name.press("Enter");
            await expect(rename.getByRole("alert")).toBeVisible();
            await expect(name).toHaveValue("Sales");
            await ui.unroute(ONE_DASHBOARD);
            await name.press("Enter");
            await expect(rename).toHaveCount(0);
            await expect(titled(ui, "Sales")).toBeVisible();
            await expect(
              ui.getByRole("article", { name: "Events per day" }),
            ).toBeVisible();

            const both = await openMenu(ui, "Sales");
            await expect(both.getByRole("menuitemradio")).toHaveText([
              "Dashboard",
              "Sales",
            ]);
            await both
              .getByRole("menuitemradio", { name: "Dashboard" })
              .click();
            await expect(titled(ui, "Dashboard")).toBeVisible();

            await ui.goBack();
            const last = await openMenu(ui, "Sales");
            await last
              .getByRole("menuitem", { name: "Delete dashboard" })
              .click();
            const question = ui.getByRole("dialog", {
              name: 'Delete the "Sales" dashboard?',
            });
            await question.getByRole("button", { name: "Cancel" }).click();
            await expect(titled(ui, "Sales")).toBeVisible();
            await openMenu(ui, "Sales");
            await last
              .getByRole("menuitem", { name: "Delete dashboard" })
              .click();
            await question.getByRole("button", { name: "Delete" }).click();
            await expect(titled(ui, "Dashboard")).toBeVisible();
            await expect(ui).toHaveURL(home);
            await expect(
              (await openMenu(ui, "Dashboard")).getByRole("menuitemradio"),
            ).toHaveText(["Dashboard"]);
            await ui.keyboard.press("Escape");

            await ui.goBack();
            await expect(
              ui.getByRole("heading", { name: "Dashboard unavailable" }),
            ).toBeVisible();
            await ui.goto(growth);
            await expect(
              ui.getByRole("heading", { name: "Dashboard unavailable" }),
            ).toBeVisible();
          });
        }),
      );
    },
  );

  test.layer(
    Layer.provideMerge(browser, e2eProject("e2e dashboards keyboard")),
  )((it) => {
    it.effect(
      "works by keyboard, deletes the default dashboard, and fits a long name on a phone",
      () =>
        Effect.gen(function* run() {
          const { page } = yield* opened;
          yield* page.use(async (ui) => {
            await ui.setViewportSize({ width: 390, height: 844 });
            const trigger = ui.getByRole("button", {
              name: "Dashboard",
              exact: true,
            });
            await trigger.focus();
            await ui.keyboard.press("Enter");
            await expect(ui.getByRole("menuitemradio")).toBeFocused();
            await ui.keyboard.press("ArrowDown");
            await ui.keyboard.press("Enter");
            await expect(
              ui.getByRole("textbox", { name: "Name" }),
            ).toBeFocused();
            await ui.keyboard.press("Escape");
            await expect(ui.getByRole("dialog")).toHaveCount(0);
            await expect(trigger).toBeFocused();
            await ui.keyboard.press("Enter");
            await expect(ui.getByRole("menuitemradio")).toBeFocused();
            await ui.keyboard.press("ArrowDown");
            await ui.keyboard.press("Enter");
            await ui.getByRole("textbox", { name: "Name" }).fill(LONG);
            await ui.keyboard.press("Enter");
            await expect(titled(ui, LONG)).toBeVisible();
            const menu = await openMenu(ui, LONG);
            await expect(menu).toBeVisible();
            expect(
              await ui.evaluate(
                () =>
                  document.documentElement.scrollWidth <=
                  document.documentElement.clientWidth,
              ),
            ).toBe(true);
            await menu
              .getByRole("menuitemradio", { name: "Dashboard" })
              .click();
            await expect(titled(ui, "Dashboard")).toBeVisible();
            await (
              await openMenu(ui, "Dashboard")
            )
              .getByRole("menuitem", { name: "Delete dashboard" })
              .click();
            await ui
              .getByRole("dialog", {
                name: 'Delete the "Dashboard" dashboard?',
              })
              .getByRole("button", { name: "Delete" })
              .click();
            await expect(titled(ui, LONG)).toBeVisible();
            await expect(
              ui.getByRole("heading", { name: "Dashboard unavailable" }),
            ).toHaveCount(0);
          });
        }),
    );
  });

  test.layer(Layer.provideMerge(browser, e2eProject("e2e dashboards race")))(
    (it) => {
      it.effect("keeps a chart being removed away after a rename", () =>
        Effect.gen(function* run() {
          const { page } = yield* opened;
          yield* page.use(async (ui) => {
            const renamed = Promise.withResolvers<null>();
            await ui.route(ONE_DASHBOARD, async (route) => {
              if (route.request().postData()?.includes("tiles") === true) {
                await renamed.promise;
              }
              return route.fallback();
            });
            const tile = ui.getByRole("article", { name: "Open errors" });
            await removeChart(ui, "Open errors");
            await expect(tile).toHaveCount(0);
            await renameTo(ui, "Dashboard", "Growth");
            await expect(titled(ui, "Growth")).toBeVisible();
            expect(await tile.count()).toBe(0);
            await renameTo(ui, "Growth", "Dashboard");
            await expect(titled(ui, "Dashboard")).toBeVisible();
            renamed.resolve(null);
            await expect(ui.getByText("Removed Open errors.")).toBeVisible();
          });
        }),
      );

      it.effect("keeps a new name while a chart is being removed", () =>
        Effect.gen(function* run() {
          const { page } = yield* opened;
          yield* page.use(async (ui) => {
            const answered = Promise.withResolvers<null>();
            const renamed = Promise.withResolvers<null>();
            await ui.route(ONE_DASHBOARD, async (route) => {
              if (route.request().postData()?.includes("tiles") !== true) {
                return route.fallback();
              }
              const response = await route.fetch();
              answered.resolve(null);
              await renamed.promise;
              return route.fulfill({ response });
            });
            const tile = ui.getByRole("article", { name: "Top events" });
            await removeChart(ui, "Top events");
            await answered.promise;
            await renameTo(ui, "Dashboard", "Sales");
            await expect(titled(ui, "Sales")).toBeVisible();
            renamed.resolve(null);
            await expect(ui.getByText("Removed Top events.")).toBeVisible();
            await ui.waitForLoadState("networkidle");
            await expect(titled(ui, "Sales")).toBeVisible();
            await expect(tile).toHaveCount(0);
          });
        }),
      );
    },
  );

  test.layer(Layer.provideMerge(browser, e2eProject("e2e dashboards order")))(
    (it) => {
      it.effect("keeps a renamed dashboard open when the order changes", () =>
        Effect.gen(function* run() {
          yield* api("/dashboards/", "POST", { name: "Alpha" });
          yield* api("/dashboards/", "POST", { name: "Beta" });
          const { page, home } = yield* opened;
          yield* page.use(async (ui) => {
            const menu = await openMenu(ui, "Dashboard");
            await menu
              .getByRole("menuitem", { name: "Delete dashboard" })
              .click();
            await ui
              .getByRole("dialog")
              .getByRole("button", { name: "Delete" })
              .click();
            await expect(titled(ui, "Alpha")).toBeVisible();
            await expect(ui).toHaveURL(home);
            await renameTo(ui, "Alpha", "Zulu");
            await ui.waitForLoadState("networkidle");
            await expect(
              (await openMenu(ui, "Zulu")).getByRole("menuitemradio"),
            ).toHaveText(["Beta", "Zulu"]);
          });
        }),
      );
    },
  );

  test.layer(Layer.provideMerge(browser, e2eProject("e2e project failure")))(
    (it) => {
      it.effect("shows empty pages when the project can't be loaded", () =>
        Effect.gen(function* run() {
          const other = yield* scopedProject("Unreachable shop");
          const { page } = yield* opened;
          yield* page.use(async (ui) => {
            await ui.route(PROJECT_DETAIL, async (route) =>
              route.fulfill({ status: 503, body: "" }),
            );
            await expect(
              ui.getByRole("button", { name: "Add chart" }),
            ).toBeEnabled();
            await ui.getByRole("combobox", { name: "Project" }).click();
            await ui.getByRole("option", { name: "Unreachable shop" }).click();
            await expect(ui).toHaveURL(new RegExp(`/${other.id}$`, "u"));
            await openEmpty(ui, "People", "No people yet");
            await openEmpty(ui, "Recordings", "No recordings yet");
            await openEmpty(ui, "Errors", "No errors yet");
          });
        }),
      );

      it.effect(
        "sends a new project's setup with the page, without chart controls",
        () =>
          Effect.gen(function* run() {
            const project = yield* scopedProject("New shop");
            const page = yield* (yield* Playwright.Browser).newPage({
              javaScriptEnabled: false,
            });
            yield* page.goto(`${OPENHAWK_URL}/project/${project.id}`);
            yield* page.use(async (ui) => {
              await expect(titled(ui, "Dashboard")).toBeVisible();
              await expect(ui.getByText("Waiting for events")).toBeVisible();
              await expect(
                ui.getByRole("region", { name: "JavaScript snippet" }),
              ).toContainText(`api_host: "${OPENHAWK_URL}"`);
              await expect(
                ui.getByRole("button", { name: "Add chart" }),
              ).toHaveCount(0);
            });
          }),
      );
    },
  );
});
