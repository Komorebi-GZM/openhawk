import { Context, Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import {
  api,
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  pageSnapshots,
  poll,
  sendSnapshots,
  waitForStream,
} from "./openhawk.ts";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const EMAIL = "times@e2e.test";
const USER = "times-user";

const pastMinute37 = () => {
  const hourAgo = new Date(Date.now() - HOUR);
  hourAgo.setUTCMinutes(37, 0, 0);
  return hourAgo.getTime();
};

const startedTitle = (time: number) =>
  new RegExp(
    `^${new Date(time)
      .toLocaleString("en-US", { timeZone: "UTC" })
      .replaceAll(/\s/gu, String.raw`\s`)}$`,
    "u",
  );

class Seeded extends Context.Service<
  Seeded,
  { readonly browser: Playwright.Browser; readonly started: number }
>()("openhawk/tests/times/Seeded") {}

const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    const started = pastMinute37();
    yield* capture(
      "$pageview",
      USER,
      new Date(Date.now() - 3.5 * HOUR).toISOString(),
      { $current_url: "https://shop.test/", $set: { email: EMAIL } },
    );
    yield* sendSnapshots(USER, "e2e-times-session", [
      ...pageSnapshots("https://shop.test/", started),
      {
        type: 3,
        timestamp: started + 10 * MINUTE,
        data: { source: 1, positions: [] },
      },
    ]);
    yield* poll(api("/persons/"), ({ text }) => {
      expect(text).toContain(EMAIL);
    });
    yield* poll(api("/session_recordings/"), ({ text }) => {
      expect(text).toContain("e2e-times-session");
    });
    yield* waitForStream(project.id);
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium), started };
  }),
).pipe(Layer.provide(Playwright.layer));

const openPerson = Effect.gen(function* open() {
  const { browser } = yield* Seeded;
  const project = yield* E2EProject;
  const page = yield* Effect.acquireRelease(
    browser.newPage({
      locale: "en-US",
      timezoneId: "UTC",
      permissions: ["local-network-access"],
    }),
    (opened) => Effect.ignore(opened.close),
  );
  yield* page.goto(`${OPENHAWK_URL}/project/${project.id}/people`);
  yield* page.use(async (ui) => {
    await ui.getByRole("link", { name: EMAIL }).click();
    await expect(ui.getByRole("heading", { name: EMAIL })).toBeVisible();
  });
  return page;
});

test.describe(() => {
  test.layer(
    Layer.provideMerge(seeded, e2eProject("e2e-times", { recording: true })),
  )((it) => {
    it.effect("shows a past event as hours ago", () =>
      Effect.gen(function* run() {
        const page = yield* openPerson;
        yield* page.use(async (ui) => {
          const row = ui
            .getByRole("table", { name: "Events" })
            .getByRole("row", { name: /Pageview/u });
          await expect(row).toContainText(/\b3 hours ago/u);
        });
      }),
    );

    it.effect("shows exactly when a recording started", () =>
      Effect.gen(function* run() {
        const { started } = yield* Seeded;
        const page = yield* openPerson;
        yield* page.use(async (ui) => {
          await ui
            .getByRole("navigation", { name: "Person" })
            .getByRole("link", { name: "Recordings" })
            .click();
          await expect(
            ui
              .getByRole("table", { name: "Recordings" })
              .getByRole("row")
              .nth(1)
              .locator("time"),
          ).toHaveAttribute("title", startedTitle(started));
        });
      }),
    );
  });
});
