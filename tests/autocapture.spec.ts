import { gunzipSync } from "node:zlib";

import { Context, Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import {
  api,
  E2EProject,
  e2eProject,
  lakeRows,
  literal,
  newPage,
  poll,
  rawRows,
} from "./openhawk.ts";
import {
  eventCount,
  inPage,
  openShop,
  recorded,
  recorderStarted,
} from "./shop.ts";

const README_DEFAULTS = "2025-11-30";

const PASSWORD = "correcthorsebatterystaple";

const HIDDEN_BUTTON = ["Visa ending 7731", "saved-card"];

const GZIP_MAGIC = "\u001F\u008B";

const readable = (recording: string) =>
  recording
    .split("\n")
    .filter((line) => line !== "")
    .map((line) =>
      JSON.stringify(
        JSON.parse(line, (_key, value: unknown) =>
          typeof value === "string" && value.startsWith(GZIP_MAGIC)
            ? gunzipSync(Buffer.from(value, "latin1")).toString("utf8")
            : value,
        ),
      ),
    )
    .join("\n");

class SessionId extends Context.Service<SessionId, string>()(
  "openhawk/tests/SessionId",
) {}

const usedShop = Layer.effect(
  SessionId,
  Effect.gen(function* useShop() {
    const playwright = yield* Playwright.Playwright;
    const browser = yield* playwright.launchScoped(chromium);
    const page = yield* Effect.provideService(
      newPage,
      Playwright.Browser,
      browser,
    );
    yield* openShop(page, "/", "array.full.js", { defaults: README_DEFAULTS });
    yield* recorderStarted(page);
    yield* poll(page.evaluate("posthog.autocapture?.isEnabled"), (enabled) => {
      expect(enabled).toBe(true);
    });
    yield* page.locator("#saved-card").click();
    yield* page.locator("input[name=email]").fill("ana@e2e.test");
    yield* page.locator("input[name=password]").fill(PASSWORD);
    yield* page.locator("#sign-up button").click();
    yield* page.locator("#add-to-cart").click();
    yield* page.locator("#size-guide").click();
    yield* page.locator("#refresh-stock").click({ clickCount: 3 });
    return yield* inPage(page, "posthog.get_session_id()");
  }),
).pipe(Layer.provide(Playwright.layer));

const found = (event: string, chain: string) =>
  lakeRows(`
    select properties.$event_type as type, properties.$el_text as text
    from events
    where event = ${literal(event)}
      and properties.$elements_chain like ${literal(chain)}
  `);

const INTERACTIONS = [
  {
    name: "a button click",
    chain: 'button:%text="Add to cart"%',
    stored: { type: "click", text: "Add to cart" },
  },
  {
    name: "a link click",
    chain: 'a:%href="#sizes"%text="Size guide"%',
    stored: { type: "click", text: "Size guide" },
  },
  {
    name: "an input change",
    chain: 'input:%name="email"%',
    stored: { type: "change", text: null },
  },
  {
    name: "a form submission",
    chain: 'form:%id="sign-up"%',
    stored: { type: "submit", text: null },
  },
];

// https://github.com/Jobflow-io/effect-playwright/blob/37cd83a9f519e324ed7e76c4978a11303fa1e1f9/src/test.ts#L355-L360
test.describe(() => {
  test.layer(e2eProject("e2e autocapture", { recording: true }))((it) => {
    it.describe.configure({ mode: "serial" });

    it.layer(usedShop)("autocapture with posthog-js", (sdk) => {
      for (const { name, chain, stored } of INTERACTIONS) {
        sdk.effect(`HawkQL finds ${name} by its element`, () =>
          Effect.gen(function* run() {
            yield* SessionId;
            yield* poll(found("$autocapture", chain), (events) => {
              expect(events).toEqual([stored]);
            });
          }),
        );
      }

      sdk.effect("the events API returns a click with its element", () =>
        Effect.gen(function* run() {
          yield* SessionId;
          yield* poll(api("/events/?event=%24autocapture"), ({ body }) => {
            expect(body).toMatchObject({
              results: expect.arrayContaining([
                expect.objectContaining({
                  elements_chain: expect.stringMatching(
                    /^button:[^;]*attr__id="add-to-cart"[^;]*text="Add to cart"/u,
                  ),
                }),
              ]),
            });
          });
        }),
      );

      sdk.effect("three quick clicks on a button are one rage click", () =>
        Effect.gen(function* run() {
          yield* SessionId;
          yield* poll(
            found("$rageclick", 'button:%text="Refresh stock"%'),
            (events) => {
              expect(events).toEqual([
                { type: "click", text: "Refresh stock" },
              ]);
            },
          );
          expect(yield* eventCount("event = '$rageclick'")).toBe(1);
        }),
      );

      sdk.effect("a click on a ph-no-capture element sends no event", () =>
        Effect.gen(function* run() {
          yield* SessionId;
          const clicks = lakeRows(`
            select properties.$el_text as text from events
            where event = '$autocapture' and properties.$event_type = 'click'
            order by timestamp
          `);
          yield* poll(clicks, (events) => {
            expect(events.map(({ text }) => text)).toEqual([
              "Create account",
              "Add to cart",
              "Size guide",
              "Refresh stock",
              "Refresh stock",
              "Refresh stock",
            ]);
          });
        }),
      );

      sdk.effect(
        "a password and a ph-no-capture element are nowhere in what is stored",
        () =>
          Effect.gen(function* run() {
            const sessionId = yield* SessionId;
            const project = yield* E2EProject;
            yield* poll(eventCount("event = '$rageclick'"), (count) => {
              expect(count).toBe(1);
            });
            const stored = Effect.map(
              Effect.all([
                Effect.map(rawRows(project.id), (events) =>
                  JSON.stringify(events),
                ),
                Effect.map(api("/persons/"), ({ text }) => text),
                Effect.map(api("/session_recordings/"), ({ text }) => text),
                Effect.map(recorded(sessionId), readable),
              ]),
              (texts) => texts.join("\n"),
            );
            yield* poll(stored, (text) => {
              expect(text).toContain("*".repeat(PASSWORD.length));
              expect(text).toContain("Refreshed 3 times");
              for (const secret of [PASSWORD, ...HIDDEN_BUTTON]) {
                expect(text).not.toContain(secret);
              }
            });
          }),
      );
    });
  });
});
