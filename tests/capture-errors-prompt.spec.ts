import { Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import { markFirstEvent } from "./database.ts";
import {
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  scopedProject,
} from "./openhawk.ts";

const browser = Layer.effect(
  Playwright.Browser,
  Effect.gen(function* launch() {
    const playwright = yield* Playwright.Playwright;
    return yield* playwright.launchScoped(chromium);
  }),
).pipe(Layer.provide(Playwright.layer));

const OFF = "Exception autocapture is off in this project's settings";
const ON = "to send one you catch";

test.describe(() => {
  test.layer(e2eProject("e2e capture errors prompt"))((it) => {
    it.layer(browser)("exception capture and the errors prompt", (ui) => {
      ui.effect(
        "switching exception capture updates this project's errors prompt at once, and leaves another project's alone",
        () =>
          Effect.gen(function* run() {
            const other = yield* scopedProject("e2e capture errors prompt B");
            yield* markFirstEvent((yield* E2EProject).id);
            yield* markFirstEvent(other.id);
            const page = yield* newPage;
            yield* page.use(async (native) => {
              const turn = async (label: string, value: "On" | "Off") => {
                const capture = native.getByRole("switch", { name: label });
                await capture.click();
                await expect(capture).toBeChecked({ checked: value === "On" });
              };
              const open = async (name: "Errors" | "Settings") => {
                await native.getByRole("link", { name, exact: true }).click();
              };
              const switchTo = async (name: string) => {
                await native.getByRole("combobox", { name: "Project" }).click();
                await native.getByRole("option", { name, exact: true }).click();
                await expect(
                  native.getByRole("combobox", { name: "Project" }),
                ).toHaveText(name);
              };
              const soon = { timeout: 5000 };
              await native.goto(`${OPENHAWK_URL}/project/${other.id}/errors`);
              await expect(native.getByText(ON)).toBeVisible();
              await switchTo("e2e capture errors prompt");
              await open("Settings");
              await turn("Exception autocapture", "Off");
              await open("Errors");
              await expect(native.getByText(OFF)).toBeVisible(soon);
              await open("Settings");
              await turn("Exception autocapture", "On");
              await open("Errors");
              await expect(native.getByText(ON)).toBeVisible(soon);
              await open("Settings");
              await turn("Exception autocapture", "Off");
              await switchTo("e2e capture errors prompt B");
              await open("Errors");
              await expect(native.getByText(ON)).toBeVisible(soon);
            });
            yield* page.close;
          }),
      );
    });
  });
});
