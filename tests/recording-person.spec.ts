import { Context, Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import {
  api,
  capture,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  pageSnapshots,
  poll,
  sendSnapshots,
} from "./openhawk.ts";

const MINUTE = 60 * 1000;

const PEOPLE = [
  {
    distinctId: "a1f0c3e9d4b27f6a8e5c0b9d3f7a2e61",
    properties: { email: "grace@e2e.test", name: "Grace Hopper" },
    href: "https://shop.test/cart",
    shown: "grace@e2e.test",
  },
  {
    distinctId: "9c2e7b14f0a35d86c1e4b7a09d3f5e28",
    properties: { name: "Ada Lovelace", username: "ada" },
    href: "https://shop.test/checkout",
    shown: "Ada Lovelace",
  },
  {
    distinctId: "5d8a1e3c7b0f42e9a6c3d1b8e7f0a4c2",
    properties: { email: " ", name: "", username: "linus" },
    href: "https://shop.test/orders",
    shown: "linus",
  },
] as const;

class Seeded extends Context.Service<
  Seeded,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/recording-person/Seeded") {}

const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    const start = Date.now() - 30 * MINUTE;
    for (const person of PEOPLE) {
      yield* capture(
        "$pageview",
        person.distinctId,
        new Date(start).toISOString(),
        { $current_url: person.href, $set: person.properties },
      );
      yield* sendSnapshots(
        person.distinctId,
        `e2e-person-${person.distinctId}`,
        pageSnapshots(person.href, start),
      );
    }
    yield* poll(api("/persons/"), ({ text }) => {
      for (const person of PEOPLE) {
        expect(text).toContain(person.distinctId);
      }
    });
    yield* poll(api("/session_recordings/"), ({ text }) => {
      for (const person of PEOPLE) {
        expect(text).toContain(`e2e-person-${person.distinctId}`);
      }
    });
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      seeded,
      e2eProject("e2e-recording-person", { recording: true }),
    ),
  )((it) => {
    it.effect(
      "names the person the same way in the recordings list and the recording header",
      () =>
        Effect.gen(function* run() {
          const { browser } = yield* Seeded;
          const project = yield* E2EProject;
          const page = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          for (const person of PEOPLE) {
            yield* page.goto(
              `${OPENHAWK_URL}/project/${project.id}/recordings`,
            );
            yield* page.use(async (ui) => {
              const row = ui
                .getByRole("row")
                .filter({ hasText: new URL(person.href).pathname });
              await expect(row).toContainText(person.shown);
              await expect(row).not.toContainText(person.distinctId);
              await row.getByRole("link").click();
              const header = ui.locator("header", {
                has: ui.getByRole("heading", { level: 1 }),
              });
              await expect(header).toContainText(person.shown);
              await expect(header).not.toContainText(person.distinctId);
            });
          }
        }),
    );
  });
});
