import { gunzipSync } from "node:zlib";

import { Effect, Layer, Schedule, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import {
  api,
  apiJson,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  literal,
  newPage,
  poll,
  scopedProject,
} from "./openhawk.ts";
import { eventCount, inPage, openShop, recorded } from "./shop.ts";

const browser = Layer.effect(
  Playwright.Browser,
  Effect.gen(function* launch() {
    const playwright = yield* Playwright.Playwright;
    return yield* playwright.launchScoped(chromium);
  }),
).pipe(Layer.provide(Playwright.layer));

const CONSOLE_LINE = "e2e console line";

const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

const sentBody = (body: Buffer | null): string => {
  if (body === null) {
    return "";
  }
  return body.subarray(0, 2).equals(GZIP_MAGIC)
    ? gunzipSync(body).toString("utf8")
    : body.toString("utf8");
};

const visitShop = Effect.gen(function* visitShop() {
  const page = yield* newPage;
  const sent: string[] = [];
  const thrown: string[] = [];
  yield* page.use(async (native) => {
    native.on("pageerror", (error) => {
      thrown.push(error.message);
    });
    native.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url().startsWith(OPENHAWK_URL)
      ) {
        sent.push(`${request.url()}\n${sentBody(request.postDataBuffer())}`);
      }
    });
  });
  yield* openShop(page, "/", "array.full.js");
  yield* poll(
    page.evaluate("posthog.sessionRecording?.started === true"),
    (started) => {
      expect(started).toBe(true);
    },
  );
  const sessionId = yield* inPage(page, "posthog.get_session_id()");
  return { page, sent, thrown, sessionId };
});

type Visit = Effect.Success<typeof visitShop>;

const JsonLine = Schema.fromJsonString(Schema.Unknown);

const RrwebInput = Schema.Tuple([
  Schema.String,
  Schema.Struct({
    type: Schema.Literal(3),
    data: Schema.Struct({ source: Schema.Literal(5) }),
  }),
]);

const hasInput = (text: string): boolean =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .some((line) =>
      Schema.is(RrwebInput)(Schema.decodeUnknownSync(JsonLine)(line)),
    );

const UNTIL_RECORDED = Schedule.spaced("250 millis").pipe(
  Schedule.upTo({ duration: "30 seconds" }),
);

const shopAround = Effect.fn("shopAround")(function* shopAround({
  page,
}: Visit) {
  yield* page.evaluate(`console.log(${JSON.stringify(CONSOLE_LINE)})`);
  yield* page.locator("h1").click({ clickCount: 3 });
  yield* page.locator("#check-out").click();
  yield* page.locator("input[name=search]").fill("socks");
});

const exceptions = (sessionId: string) =>
  eventCount(`event = '$exception' and $session_id = ${literal(sessionId)}`);

const switchOff = (label: string) =>
  Effect.gen(function* turnOff() {
    const project = yield* E2EProject;
    const page = yield* newPage;
    yield* page.goto(`${OPENHAWK_URL}/project/${project.id}/settings`);
    yield* page.use(async (ui) => {
      const capture = ui.getByRole("switch", { name: label });
      await capture.click();
      await expect(capture).not.toBeChecked();
      await expect(capture).toBeEnabled();
      await ui.reload();
      await expect(capture).not.toBeChecked();
    });
    yield* page.close;
  });

const ProjectSwitches = Schema.Struct({
  capture_console_log_opt_in: Schema.NullOr(Schema.Boolean),
  autocapture_exceptions_opt_in: Schema.NullOr(Schema.Boolean),
  session_recording_opt_in: Schema.Boolean,
});

const PROJECT_PATH = /^\/api\/projects\/\d+\/?$/u;

const settingsPage = Effect.gen(function* settingsPage() {
  const project = yield* E2EProject;
  return `${OPENHAWK_URL}/project/${project.id}/settings`;
});

// https://github.com/Jobflow-io/effect-playwright/blob/37cd83a9f519e324ed7e76c4978a11303fa1e1f9/src/test.ts#L355-L360
test.describe(() => {
  test.layer(e2eProject("e2e capture switches", { recording: true }))((it) => {
    it.describe.configure({ mode: "serial" });

    it.layer(browser)("capture switches with posthog-js", (sdk) => {
      sdk.effect(
        "with the switches on, posthog-js records console logs and captures exceptions, and never sends heatmaps",
        () =>
          Effect.gen(function* run() {
            const visit = yield* visitShop;
            yield* poll(
              visit.page.evaluate(
                "[posthog.heatmaps?.isEnabled, posthog.exceptionObserver?.isEnabled]",
              ),
              (enabled) => {
                expect(enabled).toEqual([false, true]);
              },
            );
            yield* shopAround(visit);
            yield* poll(recorded(visit.sessionId), (text) => {
              expect(text).toContain("rrweb/console@1");
              expect(text).toContain(CONSOLE_LINE);
            });
            yield* poll(exceptions(visit.sessionId), (count) => {
              expect(count).toBe(1);
            });
            yield* visit.page.close;
          }),
      );

      sdk.effect(
        "turning console logs and exception autocapture off in settings turns them off in posthog-js",
        () =>
          Effect.gen(function* run() {
            yield* switchOff("Console logs");
            yield* switchOff("Exception autocapture");
            expect(yield* apiJson("/", ProjectSwitches)).toEqual({
              capture_console_log_opt_in: false,
              autocapture_exceptions_opt_in: false,
              session_recording_opt_in: true,
            });
            const visit = yield* visitShop;
            yield* poll(
              visit.page.evaluate(
                "[posthog.heatmaps?.isEnabled, posthog.exceptionObserver?.isEnabled]",
              ),
              (enabled) => {
                expect(enabled).toEqual([false, false]);
              },
            );
            yield* shopAround(visit);
            yield* poll(
              Effect.sync(() => visit.thrown),
              (thrown) => {
                expect(thrown).toContain("Checkout total is undefined");
              },
            );
            yield* visit.page.evaluate(
              "posthog.captureException(new Error('handled checkout error'))",
            );
            yield* poll(
              Effect.sync(() => visit.sent.join("\n")),
              (sent) => {
                expect(sent).toContain("handled checkout error");
              },
            );
            const text = yield* recorded(visit.sessionId).pipe(
              Effect.filterOrFail(hasInput, () => "no input recorded yet"),
              Effect.retry(UNTIL_RECORDED),
            );
            expect(text).not.toContain("rrweb/console@1");
            expect(text).not.toContain(CONSOLE_LINE);
            expect(visit.sent.join("\n")).not.toContain(
              "Checkout total is undefined",
            );
            const detail = yield* api(`/session_recordings/${visit.sessionId}`);
            expect(detail.body).toMatchObject({ console_log_count: 0 });
            yield* poll(exceptions(visit.sessionId), (count) => {
              expect(count).toBe(1);
            });
            yield* visit.page.close;
          }),
      );
    });
  });

  test.layer(e2eProject("e2e capture switch saves", { recording: true }))(
    (it) => {
      it.layer(browser)("capture switches in settings", (ui) => {
        ui.effect(
          "keeps both switches off when the first of two saves answers last",
          () =>
            Effect.gen(function* run() {
              const url = yield* settingsPage;
              const page = yield* newPage;
              yield* page.use(async (native) => {
                let saves = 0;
                const held = Promise.withResolvers<void>();
                const firstSaved = Promise.withResolvers<void>();
                const firstAnswered = Promise.withResolvers<void>();
                await native.route(
                  (route) => PROJECT_PATH.test(route.pathname),
                  async (route) => {
                    if (route.request().method() !== "PATCH") {
                      await route.fallback();
                      return;
                    }
                    saves += 1;
                    const first = saves === 1;
                    const response = await route.fetch();
                    if (first) {
                      firstSaved.resolve();
                      await held.promise;
                    }
                    await route.fulfill({ response });
                    if (first) {
                      firstAnswered.resolve();
                    }
                  },
                );
                const capture = (label: string) =>
                  native.getByRole("switch", { name: label });
                const settled = (label: string) =>
                  Promise.all([
                    expect(capture(label)).not.toBeChecked(),
                    expect(capture(label)).toBeEnabled(),
                  ]);
                await native.goto(url);
                await capture("Exception autocapture").click();
                await firstSaved.promise;
                await capture("Console logs").click();
                await settled("Console logs");
                held.resolve();
                await firstAnswered.promise;
                await Promise.all([
                  settled("Exception autocapture"),
                  settled("Console logs"),
                ]);
                await native.reload();
                await Promise.all([
                  settled("Exception autocapture"),
                  settled("Console logs"),
                ]);
                expect(saves).toBe(2);
              });
              yield* page.close;
            }),
        );
      });
    },
  );

  test.layer(e2eProject("e2e capture switch projects", { recording: true }))(
    (it) => {
      it.layer(browser)("capture switches across projects", (ui) => {
        ui.effect(
          "a save answered after switching to another project's settings changes only the project it was made in",
          () =>
            Effect.gen(function* run() {
              const projectA = yield* E2EProject;
              const projectB = yield* scopedProject(
                "e2e capture switch projects B",
                { recording: true },
              );
              const page = yield* newPage;
              yield* page.use(async (native) => {
                const held = Promise.withResolvers<void>();
                const saved = Promise.withResolvers<void>();
                const answered = Promise.withResolvers<void>();
                let holdReads = false;
                const reads = Promise.withResolvers<void>();
                await native.route(
                  (route) => PROJECT_PATH.test(route.pathname),
                  async (route) => {
                    if (route.request().method() === "PATCH") {
                      const response = await route.fetch();
                      saved.resolve();
                      await held.promise;
                      await route.fulfill({ response });
                      answered.resolve();
                      return;
                    }
                    if (holdReads) {
                      await reads.promise;
                    }
                    await route.fallback();
                  },
                );
                const consoleLogs = native.getByRole("switch", {
                  name: "Console logs",
                });
                const showsProject = (name: string) =>
                  expect(
                    native.getByRole("combobox", { name: "Project" }),
                  ).toHaveText(name);
                const switchTo = async (name: string) => {
                  await native
                    .getByRole("combobox", { name: "Project" })
                    .click();
                  await native
                    .getByRole("option", { name, exact: true })
                    .click();
                  await showsProject(name);
                  await native.getByRole("link", { name: "Settings" }).click();
                  await expect(consoleLogs).toBeChecked();
                };
                await native.goto(
                  `${OPENHAWK_URL}/project/${projectB.id}/settings`,
                );
                await expect(consoleLogs).toBeChecked();
                await switchTo("e2e capture switch projects");
                await switchTo("e2e capture switch projects B");
                await native.evaluate("history.go(-2)");
                await showsProject("e2e capture switch projects");
                await expect(native).toHaveURL(
                  `${OPENHAWK_URL}/project/${projectA.id}/settings`,
                );
                await consoleLogs.click();
                await saved.promise;
                await native.evaluate("history.go(2)");
                await expect(native).toHaveURL(
                  `${OPENHAWK_URL}/project/${projectB.id}/settings`,
                );
                holdReads = true;
                held.resolve();
                await answered.promise;
                await expect(consoleLogs).toBeChecked();
                await expect(consoleLogs).toBeEnabled();
                await native.evaluate("history.go(-2)");
                await expect(native).toHaveURL(
                  `${OPENHAWK_URL}/project/${projectA.id}/settings`,
                );
                await expect(consoleLogs).not.toBeChecked();
                reads.resolve();
              });
              expect(
                (yield* apiJson("/", ProjectSwitches))
                  .capture_console_log_opt_in,
              ).toBe(false);
              yield* page.close;
            }),
        );
      });
    },
  );
});
