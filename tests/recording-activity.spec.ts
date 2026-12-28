import { Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import {
  capture,
  E2EProject,
  e2eProject,
  lakeRows,
  literal,
  newPage,
  OPENHAWK_URL,
  poll,
  sendWindowSnapshots,
} from "./openhawk.ts";

const MINUTE = 60 * 1000;
const VISITOR = "recording-activity-visitor";
const SESSION = "e2e-recording-activity";
const CLOCK_FAST_BY = 7 * MINUTE;

const element = (
  id: number,
  tagName: string,
  childNodes: readonly unknown[],
) => ({ type: 2, id, tagName, attributes: {}, childNodes });

const page = (heading: string, timestamp: number) => [
  {
    type: 4,
    timestamp,
    data: { href: `https://shop.test/${heading}`, width: 800, height: 600 },
  },
  {
    type: 2,
    timestamp: timestamp + 1,
    data: {
      initialOffset: { left: 0, top: 0 },
      node: {
        type: 0,
        id: 1,
        childNodes: [
          element(2, "html", [
            element(3, "head", []),
            element(4, "body", [
              element(5, "h1", [{ type: 3, id: 6, textContent: heading }]),
            ]),
          ]),
        ],
      },
    },
  },
];

const send = (
  event: string,
  tab: string,
  time: number,
  properties: Readonly<Record<string, unknown>>,
) =>
  capture(event, VISITOR, new Date(time).toISOString(), {
    $session_id: SESSION,
    $window_id: `${SESSION}-${tab}`,
    $time: (time + CLOCK_FAST_BY) / 1000,
    ...properties,
  });

const seeded = Effect.gen(function* seed() {
  const start = Date.now() - 30 * MINUTE;
  const second = start + 5000;
  for (const [tab, at, headings] of [
    ["one", start, ["cart", "checkout"]],
    ["two", second, ["help", "contact"]],
  ] as const) {
    yield* sendWindowSnapshots(VISITOR, SESSION, `${SESSION}-${tab}`, [
      ...headings.flatMap((heading, index) =>
        page(heading, at + CLOCK_FAST_BY + index * 10_000),
      ),
      {
        type: 3,
        timestamp: at + CLOCK_FAST_BY + 15_000,
        data: { source: 1, positions: [] },
      },
    ]);
  }
  yield* send("$exception", "one", start + 10_500, {
    $exception_list: [{ type: "TypeError", value: "No total" }],
  });
  yield* send("$autocapture", "one", start + 4000, {
    $current_url: "https://shop.test/cart",
    $event_type: "click",
    $elements_chain: `button.${"hover:tint.".repeat(60)}last:attr__aria-label="Pay"nth-child="1"nth-of-type="1"`,
  });
  yield* send("$pageview", "one", start - 2000, {
    $current_url: "https://shop.test/cart",
  });
  yield* send("$pageleave", "one", start + 20_000, {
    $current_url: "https://shop.test/checkout",
  });
  yield* send("asked for help", "two", second + 10_500, {});
  yield* poll(
    lakeRows(
      `select event from events where $session_id = ${literal(SESSION)}`,
    ),
    (events) => {
      expect(events).toHaveLength(5);
    },
  );
});

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      Playwright.layer,
      e2eProject("e2e-recording-activity", { recording: true }),
    ),
  )((it) => {
    it.effect(
      "the activity beside a recording jumps the player to each tab's events, opens its errors and names them as the person's page does",
      () =>
        Effect.gen(function* run() {
          yield* seeded;
          const project = yield* E2EProject;
          const playwright = yield* Playwright.Playwright;
          const browser = yield* playwright.launchScoped(chromium);
          const opened = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          yield* opened.goto(
            `${OPENHAWK_URL}/project/${project.id}/recordings/${SESSION}`,
          );
          yield* opened.use(async (ui) => {
            const activity = ui.getByRole("region", { name: "Activity" });
            const rows = activity.getByRole("listitem");
            const replayed = ui.frameLocator(".replayer-wrapper iframe");
            const jump = async (
              event: string,
              time: string,
              heading: string,
            ) => {
              const row = rows.filter({ hasText: event });
              await row.getByRole("button").click();
              await expect(row).toHaveAttribute("aria-current", "true");
              await expect(ui.getByText(`${time} / 0:15`)).toBeVisible();
              await expect(
                replayed.getByRole("heading", { name: heading }),
              ).toBeVisible();
            };
            await expect(rows).toHaveText([
              /Pageview\/cart/u,
              /0:04Clicked button with aria label "Pay"$/u,
              /0:10ExceptionTypeError: No total/u,
              /0:20Pageleave\/checkout/u,
            ]);
            await jump("Exception", "0:10", "checkout");
            await jump("Pageleave", "0:15", "checkout");
            await jump("Clicked button", "0:04", "cart");
            await jump("Pageview", "0:00", "cart");
            await ui.getByRole("combobox", { name: "Tab" }).click();
            await ui.getByRole("option", { name: "Tab 2" }).click();
            await expect(rows).toHaveText([/0:10asked for help/u]);
            await jump("asked for help", "0:10", "contact");
            await ui.getByRole("combobox", { name: "Tab" }).click();
            await ui.getByRole("option", { name: "Tab 1" }).click();
            await activity.getByRole("radio", { name: "Errors" }).click();
            await expect(rows).toHaveCount(1);
            await activity.getByRole("link", { name: "Open error" }).click();
            await expect(ui).toHaveURL(/\/errors\/[\da-f-]{36}$/u);
            await expect(
              ui.getByRole("heading", { name: /TypeError/u }),
            ).toBeVisible();
            await ui.goBack();
            await ui.getByRole("link", { name: VISITOR }).click();
            const events = ui.getByRole("table", { name: "Events" });
            await expect(events).toContainText("Pageview");
            await expect(events).toContainText("ExceptionTypeError: No total");
            await expect(events).toContainText(
              'Clicked button with aria label "Pay"',
            );
            const watch = async (width: number) => {
              await ui.setViewportSize({ width, height: 800 });
              await events
                .getByRole("row")
                .filter({ hasText: "asked for help" })
                .getByRole("link", { name: "Watch" })
                .click();
              await expect(ui.getByText("0:10 / 0:15")).toBeVisible();
              await expect(
                replayed.getByRole("heading", { name: "contact" }),
              ).toBeVisible();
              await expect(rows).toHaveText([/0:10asked for help/u]);
            };
            await watch(1280);
            await ui.goBack();
            await watch(390);
          });
        }),
    );
  });
});
