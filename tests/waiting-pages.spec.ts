import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import {
  apiJson,
  capture,
  catalogReads,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  poll,
} from "./openhawk.ts";

class Browser extends Context.Service<
  Browser,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/waiting-pages/Browser") {}

const launched = Layer.effect(
  Browser,
  Effect.gen(function* launch() {
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const Project = Schema.Struct({ ingested_event: Schema.Boolean });

const WAIT_WINDOW_MS = 7000;
const FILLS_WITHIN_MS = 5000;
const USER = "waiting-pages-user";

const PAGES = [
  {
    path: "people",
    list: /\/api\/projects\/\d+\/persons\/?(?:\?.*)?$/u,
    waiting: "No people yet",
    event: "$identify",
    properties: { $set: { email: "first-person@example.com" } },
    shows: /first-person@example\.com/u,
  },
  {
    path: "errors",
    list: /\/api\/projects\/\d+\/error_tracking\/query\/issues\/?$/u,
    waiting: "No errors yet",
    event: "$exception",
    properties: {
      $exception_list: [{ type: "TypeError", value: "First error e2e" }],
    },
    shows: /First error e2e/u,
  },
];

test.describe(() => {
  test.describe.configure({ timeout: 120_000 });
  for (const { path, list, waiting, event, properties, shows } of PAGES) {
    test.layer(Layer.provideMerge(launched, e2eProject(`e2e-empty-${path}`)))(
      (it) => {
        it.effect(
          `fills the empty ${path} page within seconds without a reload, then stops checking`,
          () =>
            Effect.gen(function* run() {
              const { browser } = yield* Browser;
              const project = yield* E2EProject;
              const page = yield* newPage.pipe(
                Effect.provideService(Playwright.Browser, browser),
              );
              yield* capture("$pageview", USER, new Date().toISOString(), {
                $process_person_profile: false,
              });
              yield* poll(apiJson("/", Project), (seen) => {
                expect(seen.ingested_event).toBe(true);
              });
              const reads = yield* catalogReads;
              let checks = 0;
              yield* page.use(async (ui) => {
                ui.on("request", (request) => {
                  if (list.test(request.url())) {
                    checks += 1;
                  }
                });
                await ui.goto(`${OPENHAWK_URL}/project/${project.id}/${path}`);
                await expect(
                  ui.getByRole("heading", { name: waiting }),
                ).toBeVisible();
              });
              yield* Effect.sleep(WAIT_WINDOW_MS);
              expect(checks).toBeGreaterThanOrEqual(3);
              yield* poll(catalogReads, (now) => {
                expect(now, "the page woke the fold").toBeGreaterThan(reads);
              }).pipe(Effect.retry({ times: 1 }));
              yield* capture(event, USER, new Date().toISOString(), properties);
              yield* page.use(async (ui) => {
                await expect(ui.getByRole("link", { name: shows })).toBeVisible(
                  { timeout: FILLS_WITHIN_MS },
                );
                await ui.waitForLoadState("networkidle");
              });
              const filled = checks;
              yield* Effect.sleep(WAIT_WINDOW_MS);
              expect(checks).toBe(filled);
            }),
        );
      },
    );
  }
});
