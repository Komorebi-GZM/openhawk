import { Context, Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import {
  api,
  E2EProject,
  e2eProject,
  newPage,
  OPENHAWK_URL,
  poll,
  sendSnapshots,
} from "./openhawk.ts";

const MINUTE = 60 * 1000;
const SESSION = "e2e-mobile-recording";
const ROOT = 512_223;
const GIFT_WRAP = 244_645_079;

const PAYMENT = {
  id: 9_100_200,
  x: 15,
  y: 300,
  width: 380,
  height: 80,
  type: "placeholder",
  label: "Payment sheet",
};

const giftWrap = (checked: boolean) => ({
  id: GIFT_WRAP,
  x: 15,
  y: 200,
  width: 380,
  height: 32,
  type: "input",
  inputType: "checkbox",
  label: "Gift wrap",
  checked,
  disabled: !checked,
});

const words = (id: number, text: string) => ({
  id,
  x: 15,
  y: 109,
  width: 380,
  height: 37,
  type: "text",
  text,
  style: { color: "#000000", fontSize: 27, horizontalAlign: "left" },
});

const screen = (timestamp: number, childWireframes: readonly unknown[]) => ({
  type: 2,
  timestamp,
  data: {
    initialOffset: { top: 0, left: 0 },
    wireframes: [
      { id: ROOT, x: 0, y: 0, width: 411, height: 914, childWireframes },
    ],
  },
});

const recording = (start: number) => [
  {
    type: 4,
    timestamp: start,
    data: { href: "shop.CartActivity", width: 411, height: 914 },
  },
  screen(start, [words(7_475_500, "Lab Shop"), giftWrap(false), PAYMENT]),
  {
    type: 3,
    timestamp: start + 2000,
    data: { source: 2, type: 7, id: 0, pointerType: 2, x: 30, y: 216 },
  },
  {
    type: 3,
    timestamp: start + 2100,
    data: {
      source: 0,
      updates: [{ parentId: ROOT, wireframe: giftWrap(true) }],
    },
  },
  {
    type: 5,
    timestamp: start + 4000,
    data: { tag: "keyboard", payload: { open: true, height: 336 } },
  },
  screen(start + 6000, [words(7_475_500, "Coupon")]),
  {
    type: 5,
    timestamp: start + 8000,
    data: { tag: "keyboard", payload: { open: false } },
  },
  screen(start + 10_000, [words(261_250_993, "Thank you")]),
  {
    type: 3,
    timestamp: start + 12_000,
    data: { source: 2, type: 9, id: 0, pointerType: 2, x: 30, y: 216 },
  },
];

class Seeded extends Context.Service<
  Seeded,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/mobile-recording/Seeded") {}

const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    yield* sendSnapshots(
      "mobile-recording-visitor",
      SESSION,
      recording(Date.now() - 30 * MINUTE),
    );
    yield* poll(api("/session_recordings/"), ({ text }) => {
      expect(text).toContain(SESSION);
    });
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      seeded,
      e2eProject("e2e-mobile-recording", { recording: true }),
    ),
  )((it) => {
    it.effect("plays an app's screens, changes and keyboard", () =>
      Effect.gen(function* run() {
        const { browser } = yield* Seeded;
        const project = yield* E2EProject;
        const opened = yield* newPage.pipe(
          Effect.provideService(Playwright.Browser, browser),
        );
        yield* opened.goto(
          `${OPENHAWK_URL}/project/${project.id}/recordings/${SESSION}`,
        );
        yield* opened.use(async (ui) => {
          const app = ui.frameLocator(".replayer-wrapper iframe");
          const seek = ui.getByRole("slider", { name: "Seek" });
          const box = app.getByRole("checkbox", { name: "Gift wrap" });
          const keyboard = app.getByText("Keyboard");
          await expect(app.getByText("Lab Shop")).toBeVisible();
          await expect(box).not.toBeChecked();
          await expect(box).toBeDisabled();
          await expect(app.getByText("Payment sheet")).toBeVisible();
          await seek.fill("2050");
          await expect(ui.locator(".replayer-mouse")).toHaveClass(
            /touch-active/u,
          );
          await seek.fill("3000");
          await expect(box).toBeChecked();
          await expect(box).toBeEnabled();
          await expect(keyboard).toBeHidden();
          await seek.fill("5000");
          await expect(keyboard).toBeVisible();
          await seek.fill("7000");
          await expect(app.getByText("Coupon")).toBeVisible();
          await expect(keyboard).toBeVisible();
          await seek.fill("9000");
          await expect(keyboard).toBeHidden();
          await seek.fill("11000");
          await expect(app.getByText("Thank you")).toBeVisible();
          await seek.fill("1000");
          await expect(box).not.toBeChecked();
        });
      }),
    );
  });
});
