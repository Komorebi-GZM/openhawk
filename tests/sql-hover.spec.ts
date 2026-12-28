import { Effect, Layer } from "effect";
import { expect, test } from "effect-playwright/test";

import { openApp, seeded } from "./navigation-support.ts";
import { e2eProject } from "./openhawk.ts";

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      seeded,
      e2eProject("e2e-sql-hover", { recording: true }),
    ),
  )((it) => {
    it.effect("runs a chart's SQL on the click, not on the hover", () =>
      Effect.gen(function* run() {
        const { page, network, base } = yield* openApp("");
        yield* page.use(async (ui) => {
          const surface = ui
            .getByRole("article", { name: "Events per day" })
            .getByTestId("panel-body");
          await expect(surface).toBeVisible();
          await network.quiet();
          const before = network.sent.length;
          await surface.hover();
          await ui.waitForTimeout(1000);
          expect(network.since(before)).toEqual([]);
          await surface.click();
          await expect(
            ui.getByRole("table", { name: "Results" }),
          ).toBeVisible();
          expect(network.since(before)).toEqual([
            expect.stringMatching(/^POST .*\/query$/u),
          ]);
          await expect(ui).toHaveURL((url) =>
            url.href.startsWith(`${base}/sql?q=`),
          );
        });
      }),
    );
  });
});
