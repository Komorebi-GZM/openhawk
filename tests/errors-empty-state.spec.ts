import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { PostHog } from "posthog-node";

import { markFirstEvent } from "./database.ts";
import {
  apiJson,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  poll,
} from "./openhawk.ts";

class Browser extends Context.Service<
  Browser,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/errors-empty-state/Browser") {}

const launched = Layer.effect(
  Browser,
  Effect.gen(function* launch() {
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const Issues = Schema.Struct({
  results: Schema.Array(Schema.Struct({ name: Schema.String })),
});

const NO_ERRORS = "No errors yet";

const POLL_WITH_SLACK_MS = 45_000;

// https://github.com/Jobflow-io/effect-playwright/blob/37cd83a9f519e324ed7e76c4978a11303fa1e1f9/src/test.ts#L355-L360
test.describe(() => {
  test.layer(Layer.provideMerge(launched, e2eProject("e2e-errors-empty")))(
    (it) => {
      it.effect(
        "waits for the first exception, then lists it once one is ingested",
        () =>
          Effect.gen(function* run() {
            const { browser } = yield* Browser;
            const project = yield* E2EProject;
            const page = yield* newPage.pipe(
              Effect.provideService(Playwright.Browser, browser),
            );
            yield* markFirstEvent(project.id);
            yield* page.goto(`${OPENHAWK_URL}/project/${project.id}/errors`);
            yield* page.use(async (ui) => {
              await expect(
                ui.getByRole("heading", { name: NO_ERRORS }),
              ).toBeVisible();
              await expect(
                ui.getByText("posthog.captureException(error)"),
              ).toBeVisible();
              await expect(
                ui.getByRole("table", { name: "Issues" }),
              ).toHaveCount(0);
              await expect(ui.getByText(/waiting for errors/iu)).toHaveCount(1);
              await expect(
                ui.getByRole("radiogroup", { name: "Status" }),
              ).toHaveCount(0);
            });

            const posthog = new PostHog(project.token, {
              host: OPENHAWK_URL,
              flushAt: 1,
              flushInterval: 0,
            });
            posthog.captureException(new TypeError("First exception e2e"), {
              distinctId: "first-exception-user",
            });
            yield* Effect.promise(() => posthog.shutdown());
            yield* poll(
              apiJson("/error_tracking/issues/", Issues),
              ({ results }) => {
                expect(results).toHaveLength(1);
              },
            );

            yield* page.use(async (ui) => {
              await expect(
                ui
                  .getByRole("table", { name: "Issues" })
                  .getByRole("link", { name: /First exception e2e/u }),
              ).toBeVisible({ timeout: POLL_WITH_SLACK_MS });
              await expect(
                ui.getByRole("heading", { name: NO_ERRORS }),
              ).toHaveCount(0);
              await expect(
                ui.getByRole("radiogroup", { name: "Status" }),
              ).toBeVisible();
            });
          }),
      );
    },
  );
});
