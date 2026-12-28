import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import { pickDateRange } from "./date-range.ts";
import { issueEvents } from "./issue-events.ts";
import {
  api,
  apiJson,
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

const PAGE_URL = "http://shop.test/?token=phc_not_a_secret&fail=1";
const MESSAGE = "Cannot read properties of undefined (reading 'price')";
const BUYER = { distinctId: "buyer-7f3a", email: "grace@e2e.test" };
const DEVICE = "device-0c91";
const SESSION = "e2e-error-pages-session";
const PERSONLESS = { $process_person_profile: false };

const thrown = (type: string, value: string, level: string) => ({
  $exception_level: level,
  $exception_list: [
    {
      type,
      value,
      mechanism: { handled: false, type: "onerror" },
      stacktrace: {
        type: "raw",
        frames: [
          {
            platform: "web:javascript",
            filename: PAGE_URL,
            function: "?",
            lineno: 95,
            colno: 62,
            in_app: true,
          },
        ],
      },
    },
  ],
});

const Issues = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String }),
  ),
});

const at = (minutes: number) =>
  new Date(Date.now() - minutes * MINUTE).toISOString();

class Seeded extends Context.Service<
  Seeded,
  {
    readonly browser: Playwright.Browser;
    readonly typeError: string;
    readonly rangeError: string;
  }
>()("openhawk/tests/error-pages/Seeded") {}

const seeded = Layer.effect(
  Seeded,
  Effect.gen(function* seed() {
    yield* capture("$pageview", BUYER.distinctId, at(30), {
      $set: { email: BUYER.email },
    });
    yield* capture(
      "$exception",
      BUYER.distinctId,
      at(20),
      thrown("TypeError", MESSAGE, "error"),
    );
    yield* capture("$exception", DEVICE, at(10), {
      ...thrown("TypeError", MESSAGE, "error"),
      ...PERSONLESS,
    });
    yield* capture("$exception", BUYER.distinctId, at(5), {
      ...thrown("RangeError", "Invalid array length", "fatal"),
      $session_id: SESSION,
      $current_url: "https://shop.test/cart",
    });
    yield* sendSnapshots(
      BUYER.distinctId,
      SESSION,
      pageSnapshots("https://shop.test/cart", Date.now() - 5 * MINUTE),
    );
    yield* poll(api(`/session_recordings/${SESSION}`), ({ status }) => {
      expect(status).toBe(200);
    });
    yield* poll(api("/persons/"), ({ text }) => {
      expect(text).toContain(BUYER.email);
    });
    const listed = apiJson("/error_tracking/issues/", Issues);
    yield* poll(listed, ({ results }) => {
      expect(results.map((issue) => issue.name).toSorted()).toEqual([
        "RangeError",
        "TypeError",
      ]);
    });
    const issues = yield* listed;
    const idOf = (name: string) =>
      issues.results.find((issue) => issue.name === name)?.id ?? "";
    const typeError = idOf("TypeError");
    yield* poll(issueEvents(typeError), (events) => {
      const text = JSON.stringify(events);
      expect(text).toContain(BUYER.distinctId);
      expect(text).toContain(DEVICE);
    });
    const playwright = yield* Playwright.Playwright;
    return {
      browser: yield* playwright.launchScoped(chromium),
      typeError,
      rangeError: idOf("RangeError"),
    };
  }),
).pipe(Layer.provide(Playwright.layer));

const open = (path: string) =>
  Effect.gen(function* openPage() {
    const { browser } = yield* Seeded;
    const project = yield* E2EProject;
    const page = yield* newPage.pipe(
      Effect.provideService(Playwright.Browser, browser),
    );
    yield* page.goto(`${OPENHAWK_URL}/project/${project.id}${path}`);
    return page;
  });

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      seeded,
      e2eProject("e2e-error-pages", { recording: true }),
    ),
  )((it) => {
    it.effect(
      "shows the issue message under its name and a short frame location beside the function",
      () =>
        Effect.gen(function* run() {
          const { typeError } = yield* Seeded;
          const page = yield* open(`/errors/${typeError}`);
          yield* page.use(async (ui) => {
            const header = ui.locator("header", {
              has: ui.getByRole("heading", { level: 1, name: "TypeError" }),
            });
            await expect(
              header.getByText(MESSAGE, { exact: true }),
            ).toBeVisible();
            const frame = ui.getByTestId("stack-trace").getByRole("listitem");
            await expect(frame).toHaveCount(1);
            const name = frame.getByText("<anonymous>", { exact: true });
            const location = frame.getByText("shop.test/:95:62", {
              exact: true,
            });
            await expect(name).toBeVisible();
            await expect(location).toBeVisible();
            await expect(location).toHaveAttribute(
              "title",
              `${PAGE_URL}:95:62`,
            );
            await expect(frame).not.toContainText("phc_not_a_secret");
            const nameBox = await name.boundingBox();
            const locationBox = await location.boundingBox();
            expect(nameBox).not.toBeNull();
            expect(locationBox).not.toBeNull();
            if (nameBox === null || locationBox === null) {
              return;
            }
            const gap = locationBox.x - (nameBox.x + nameBox.width);
            expect(gap).toBeGreaterThanOrEqual(0);
            expect(gap).toBeLessThan(40);
            expect(locationBox.y).toBeLessThan(nameBox.y + nameBox.height);
            expect(nameBox.y).toBeLessThan(locationBox.y + locationBox.height);
          });
        }),
    );

    it.effect(
      "names the person of each issue event and links to their page",
      () =>
        Effect.gen(function* run() {
          const { typeError } = yield* Seeded;
          const page = yield* open(`/errors/${typeError}`);
          yield* page.use(async (ui) => {
            const events = ui.getByRole("table", { name: "Events" });
            await expect(
              events.getByRole("columnheader", { name: "Person" }),
            ).toBeVisible();
            await expect(
              events.getByRole("columnheader", { name: "Recording" }),
            ).toHaveCount(0);
            await expect(
              events.getByText(DEVICE, { exact: true }),
            ).toBeVisible();
            await expect(
              events.getByRole("link", { name: DEVICE }),
            ).toHaveCount(0);
            const buyer = events.getByRole("link", { name: BUYER.email });
            await expect(buyer).toBeVisible();
            await expect(events).not.toContainText(BUYER.distinctId);
            await expect(
              events.getByRole("columnheader", { name: "Page" }),
            ).toHaveCount(0);
            await buyer.click();
            await expect(
              ui.getByRole("heading", { level: 1, name: BUYER.email }),
            ).toBeVisible();
          });
        }),
    );

    it.effect(
      "shows the page of an issue event, and its recording when it has one",
      () =>
        Effect.gen(function* run() {
          const { rangeError } = yield* Seeded;
          const page = yield* open(`/errors/${rangeError}`);
          yield* page.use(async (ui) => {
            const events = ui.getByRole("table", { name: "Events" });
            await expect(
              events.getByRole("columnheader", { name: "Recording" }),
            ).toBeVisible();
            await expect(
              events.getByRole("cell", { name: "/cart", exact: true }),
            ).toBeVisible();
            await expect(
              events.getByRole("link", { name: "Watch" }),
            ).toHaveAttribute(
              "href",
              new RegExp(`/recordings/${SESSION}\\?event=[\\da-f-]{36}$`, "u"),
            );
          });
        }),
    );

    it.effect(
      "lists the errors of the picked range, and opens an older one with its last events",
      () =>
        Effect.gen(function* run() {
          yield* capture("$exception", DEVICE, at(20 * 24 * 60), {
            ...thrown("SyntaxError", "Unexpected token", "error"),
            ...PERSONLESS,
          });
          const month = Effect.flatMap(
            api("/error_tracking/query/issues/", "POST", {
              dateRange: { date_from: "-30d" },
            }),
            ({ body }) => Schema.decodeUnknownEffect(Issues)(body),
          );
          yield* poll(month, ({ results }) => {
            expect(results.map(({ name }) => name)).toContain("SyntaxError");
          });
          const id = (yield* month).results.find(
            ({ name }) => name === "SyntaxError",
          )?.id;
          const page = yield* open("/errors");
          yield* page.use(async (ui) => {
            const table = ui.getByRole("table", { name: "Issues" });
            const older = table.getByRole("link", { name: /SyntaxError/u });
            await expect(
              table.getByRole("link", { name: /RangeError/u }),
            ).toBeVisible();
            await expect(older).toHaveCount(0);
            await pickDateRange(ui, "Last 30 days");
            await older.click();
            await expect(
              ui.getByText("1 event in the last 30 days"),
            ).toBeVisible();
            await ui.getByRole("button", { name: "Ignore" }).click();
            await expect(
              ui.getByRole("button", { name: "Reopen" }),
            ).toBeVisible();
            await expect(
              ui.getByText("1 event in the last 30 days"),
            ).toBeVisible();
          });
          const recent = yield* open(`/errors/${id}`);
          yield* recent.use(async (ui) => {
            await expect(
              ui.getByText("0 events in the last 7 days"),
            ).toBeVisible();
            await expect(ui.getByTestId("stack-trace")).toContainText(
              "Unexpected token",
            );
            await expect(
              ui.getByRole("table", { name: "Events" }),
            ).toContainText(DEVICE);
            await ui
              .getByRole("button", { name: "Show the last 30 days" })
              .click();
            await expect(
              ui.getByText("1 event in the last 30 days"),
            ).toBeVisible();
          });
        }),
    );

    it.effect("shows severity as a chip and colours only critical", () =>
      Effect.gen(function* run() {
        const page = yield* open("/errors");
        yield* page.use(async (ui) => {
          const table = ui.getByRole("table", { name: "Issues" });
          const typeError = table
            .getByRole("row")
            .filter({ hasText: "TypeError" });
          const rangeError = table
            .getByRole("row")
            .filter({ hasText: "RangeError" });
          await expect(typeError).toContainText("High");
          await expect(typeError).not.toContainText("severity");
          const critical = rangeError.getByText("Critical", {
            exact: true,
          });
          await expect(critical).toBeVisible();
          const level = typeError.getByText("High", { exact: true });
          expect(
            await level.evaluate(
              (element) => getComputedStyle(element).backgroundColor,
            ),
          ).not.toBe("rgba(0, 0, 0, 0)");
          const [shown, bad] = await critical.evaluate((element) => {
            const probe = document.createElement("span");
            probe.style.color = "var(--o-bad)";
            element.insertAdjacentElement("afterend", probe);
            const colours = [
              getComputedStyle(element).color,
              getComputedStyle(probe).color,
            ];
            probe.remove();
            return colours;
          });
          expect(shown).toBe(bad);
          const highColour = await level.evaluate(
            (element) => getComputedStyle(element).color,
          );
          expect(highColour).not.toBe(bad);
        });
      }),
    );

    it.effect(
      "shows every readable exception when others in the event have null or malformed fields",
      () =>
        Effect.gen(function* run() {
          yield* capture("$exception", DEVICE, at(1), {
            ...PERSONLESS,
            $exception_type: "CheckoutError",
            $exception_list: [
              {
                type: "CheckoutError",
                value: "Payment failed",
                stacktrace: {
                  type: "raw",
                  frames: [
                    {
                      platform: "ruby",
                      filename: "app/checkout.rb",
                      function: "charge",
                      lineno: "42",
                    },
                  ],
                },
              },
              {
                type: "GatewayError",
                value: "Card declined",
                stacktrace: null,
              },
              { type: null, value: null, stacktrace: { frames: null } },
              { type: "MalformedError", value: {} },
            ],
          });
          const listed = apiJson("/error_tracking/issues/", Issues);
          yield* poll(listed, ({ results }) => {
            expect(results.map(({ name }) => name)).toContain("CheckoutError");
          });
          const { results } = yield* listed;
          const issue = results.find(({ name }) => name === "CheckoutError");
          const page = yield* open(`/errors/${issue?.id}`);
          yield* page.use(async (ui) => {
            const trace = ui.getByTestId("stack-trace");
            await expect(trace.getByRole("paragraph")).toHaveText([
              "CheckoutError: Payment failed",
              "GatewayError: Card declined",
              "Error",
            ]);
            await expect(trace.getByRole("listitem")).toHaveText([
              /charge.*app\/checkout\.rb:42/u,
            ]);
          });
        }),
    );
  });
});
