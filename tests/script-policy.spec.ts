import { Context, Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import { loaded } from "./loading.ts";
import { E2EProject, e2eProject, newPage, OPENHAWK_URL } from "./openhawk.ts";

class Browser extends Context.Service<
  Browser,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/script-policy/Browser") {}

const launched = Layer.effect(
  Browser,
  Effect.gen(function* launch() {
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

test.describe(() => {
  test.layer(Layer.mergeAll(launched, e2eProject("e2e-script-policy")))(
    (it) => {
      it.effect("a page runs its own scripts and no others", () =>
        Effect.gen(function* run() {
          const { browser } = yield* Browser;
          const project = yield* E2EProject;
          const opened = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          yield* opened.use(async (ui) => {
            const blocked: string[] = [];
            await ui.exposeFunction("reportBlocked", (directive: string) => {
              blocked.push(directive);
            });
            await ui.addInitScript(() => {
              addEventListener("securitypolicyviolation", (event) => {
                const report: unknown = Reflect.get(
                  globalThis,
                  "reportBlocked",
                );
                if (typeof report === "function") {
                  Reflect.apply(report, undefined, [event.effectiveDirective]);
                }
              });
            });
            const first = await ui.goto(
              `${OPENHAWK_URL}/project/${project.id}/settings`,
            );
            const second = await ui.goto(
              `${OPENHAWK_URL}/project/${project.id}/settings`,
            );
            const policies = [first, second].map(
              (response) => response?.headers()["content-security-policy"],
            );
            expect(policies[0]).toMatch(
              /^script-src 'self' 'nonce-[^']+'; base-uri 'self'(?:;|$)/u,
            );
            const nonces = policies.map(
              (policy) => /'nonce-(?<nonce>[^']+)'/u.exec(policy ?? "")?.[1],
            );
            expect(nonces[0]).not.toBe(nonces[1]);
            await expect(
              ui.getByRole("heading", { name: "Personal API keys" }),
            ).toBeVisible();
            await loaded(ui);
            await ui.evaluate(() => {
              Reflect.set(globalThis, "samePage", true);
            });
            await ui.getByRole("link", { name: "Recordings" }).click();
            await expect(ui).toHaveURL(/\/recordings/u);
            expect(
              await ui.evaluate(() => Reflect.has(globalThis, "samePage")),
            ).toBe(true);
            expect(blocked).toEqual([]);

            await ui.evaluate(() => {
              const script = document.createElement("script");
              script.textContent = "document.title = 'inline script ran'";
              const image = document.createElement("img");
              image.setAttribute("onerror", "document.title = 'handler ran'");
              image.src = "data:,x";
              document.body.appendChild(script);
              document.body.appendChild(image);
            });
            await expect
              .poll(() => blocked.toSorted())
              .toEqual(["script-src-attr", "script-src-elem"]);
            expect(await ui.title()).not.toContain("ran");
          });
        }),
      );
    },
  );
});
