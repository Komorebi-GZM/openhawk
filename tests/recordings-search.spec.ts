import type { Page } from "@playwright/test";
import { Effect, Layer } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";

import { dialectSql } from "./database.ts";
import {
  api,
  E2EProject,
  e2eProject,
  literal,
  newPage,
  OPENHAWK_URL,
  pageSnapshots,
  poll,
  sendSnapshots,
} from "./openhawk.ts";

const VISITORS = [
  "user_42",
  "userX42",
  "100%-off",
  "100-off",
  String.raw`shop\ada`,
  "shopada",
];
const HOUR = 60 * 60 * 1000;

const seeded = Layer.effectDiscard(
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    const person = `${literal(crypto.randomUUID())}, ${project.id}, '{"email":"ada@e2e.test"}', 'user_42', 0`;
    yield* dialectSql({
      postgres: `insert into persons (id, project_id, properties, root_distinct_id, root_generation)
        values (${person})`,
      d1: `insert into persons (id, project_id, properties, root_distinct_id, root_generation, pk)
        select ${person}, coalesce(max(pk), 0) + 1 from persons`,
    });
    for (const [index, visitor] of VISITORS.entries()) {
      yield* sendSnapshots(
        visitor,
        `e2e-search-${String(index)}`,
        pageSnapshots("https://shop.test/cart", Date.now() - HOUR),
      );
    }
    yield* poll(
      api("/session_recordings/?date_from=-1d&limit=100"),
      ({ text }) => {
        for (const index of VISITORS.keys()) {
          expect(text).toContain(`e2e-search-${String(index)}`);
        }
      },
    );
  }),
);

const browser = Layer.effect(
  Playwright.Browser,
  Effect.flatMap(Playwright.Playwright, (playwright) =>
    playwright.launchScoped(chromium),
  ),
).pipe(Layer.provide(Playwright.layer));

const openPage = (path: string) =>
  Effect.gen(function* open() {
    const project = yield* E2EProject;
    const page = yield* newPage;
    yield* page.goto(`${OPENHAWK_URL}/project/${project.id}${path}`);
    return page;
  });

const searchFor = async (ui: Page, text: string) => {
  const search = ui.getByRole("searchbox");
  await search.fill(text);
  await search.press("Enter");
};

const expectOnly = async (ui: Page, text: string, visitor: string) => {
  await searchFor(ui, text);
  const rows = ui.getByRole("table", { name: "Recordings" }).getByRole("row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText(visitor);
};

test.describe(() => {
  test.layer(
    Layer.provideMerge(
      Layer.merge(browser, seeded),
      e2eProject("e2e-recordings-search", { recording: true }),
    ),
  )((it) => {
    for (const path of ["/recordings", "/people"]) {
      it.effect(
        `keeps the search on ${path} when nothing matches before the first event`,
        () =>
          Effect.gen(function* run() {
            const page = yield* openPage(path);
            yield* page.use(async (ui) => {
              const rows = ui.getByRole("table").getByRole("row");
              await expect(rows.nth(1)).toBeVisible();
              await searchFor(ui, "nobody-here");
              await expect(ui.getByText("No matches")).toBeVisible();
              await searchFor(ui, "");
              await expect(rows.nth(1)).toBeVisible();
            });
          }),
      );
    }

    it.effect("finds recordings by exactly the text typed", () =>
      Effect.gen(function* run() {
        const page = yield* openPage("/recordings");
        yield* page.use(async (ui) => {
          await expectOnly(ui, "user_42", "user_42");
          await expectOnly(ui, "%", "100%-off");
          await expectOnly(ui, String.raw`P\A`, String.raw`shop\ada`);
        });
      }),
    );
  });
});
