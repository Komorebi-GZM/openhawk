import type { Page } from "@playwright/test";
import { Context, Effect, Layer, Schema } from "effect";
import { chromium, Playwright } from "effect-playwright";
import { expect, test } from "effect-playwright/test";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  parseJson,
} from "./openhawk.ts";

class Browser extends Context.Service<
  Browser,
  { readonly browser: Playwright.Browser }
>()("openhawk/tests/api-keys/Browser") {}

const launched = Layer.effect(
  Browser,
  Effect.gen(function* launch() {
    const playwright = yield* Playwright.Playwright;
    return { browser: yield* playwright.launchScoped(chromium) };
  }),
).pipe(Layer.provide(Playwright.layer));

const isKeyList = (url: URL) =>
  url.pathname.replace(/\/$/u, "") === "/api/personal_api_keys";

const keyRequest = Effect.fn("keyRequest")(function* keyRequest(
  key: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
) {
  const project = yield* E2EProject;
  const request = HttpClientRequest.make(method)(
    `${OPENHAWK_URL}/api/projects/${project.id}${path}`,
  ).pipe(HttpClientRequest.bearerToken(key), (each) =>
    body === undefined ? each : HttpClientRequest.bodyJsonUnsafe(each, body),
  );
  const response = yield* HttpClient.execute(request);
  const text = yield* response.text;
  return {
    status: response.status,
    body: text === "" ? null : yield* parseJson(text),
  };
});

const runQuery = (key: string) =>
  keyRequest(key, "POST", "/query", {
    query: { kind: "HogQLQuery", query: "SELECT 1 AS one" },
  });

const deleteNobody = (key: string) =>
  keyRequest(key, "POST", "/persons/bulk_delete", {
    distinct_ids: ["e2e-scopes-nobody"],
  });

const QueryAnswer = Schema.Struct({
  results: Schema.Array(Schema.Array(Schema.Unknown)),
});

const scopeChoice = (ui: Page, object: string, level: string) =>
  ui
    .getByRole("dialog")
    .getByRole("radiogroup", { name: object })
    .getByRole("radio", { name: level });

const shownKey = async (ui: Page) => {
  const dialog = ui.getByRole("dialog");
  await dialog.getByRole("button", { name: "Create key" }).click();
  const value = ui.getByTestId("new-key-value");
  await expect(value).toHaveText(/^phx_/u);
  await ui.keyboard.press("Escape");
  await expect(value).toBeVisible();
  const text = (await value.textContent()) ?? "";
  await dialog.getByRole("button", { name: "Done" }).click();
  return text;
};

const revokeByLabel = async (ui: Page, label: string) => {
  const button = ui.getByRole("button", { name: `Revoke ${label}` });
  await button.click();
  await ui.getByRole("dialog").getByRole("button", { name: "Revoke" }).click();
  await expect(button).toHaveCount(0);
};

const KEYS_URL = `${OPENHAWK_URL}/api/personal_api_keys/`;

const CreatedKey = Schema.Struct({ id: Schema.String });

const keyRow = (ui: Page, label: string) =>
  ui
    .getByRole("list", { name: "API keys" })
    .getByRole("listitem")
    .filter({ hasText: label });

const shownScopes = async (ui: Page, label: string) => {
  await keyRow(ui, label)
    .getByRole("button", { name: `Edit ${label}` })
    .click();
  const dialog = ui.getByRole("dialog");
  await expect(dialog.getByLabel("Label")).toHaveValue(label);
  const preset = await dialog
    .getByRole("combobox", { name: "Preset" })
    .textContent();
  const levels = await Promise.all(
    (await dialog.getByRole("radiogroup").all()).map(async (object) => {
      const level = await object
        .getByRole("radio", { checked: true })
        .textContent();
      return `${await object.getAttribute("aria-label")}: ${level}`;
    }),
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  return levels.length === 0
    ? [preset?.replace("▼", "")]
    : levels.filter((level) => !level.endsWith(": No access")).toSorted();
};

const expectScopes = async (
  ui: Page,
  label: string,
  scopes: readonly string[],
) => {
  await expect
    .poll(async () => shownScopes(ui, label))
    .toEqual(scopes.toSorted());
};

test.describe(() => {
  test.layer(Layer.provideMerge(launched, e2eProject("e2e-api-keys")))((it) => {
    it.effect("lists a key created while the key list is loading", () =>
      Effect.gen(function* run() {
        const { browser } = yield* Browser;
        const project = yield* E2EProject;
        const page = yield* newPage.pipe(
          Effect.provideService(Playwright.Browser, browser),
        );
        yield* page.goto(`${OPENHAWK_URL}/project/${project.id}/settings`);
        yield* page.use(async (ui) => {
          await ui.waitForLoadState("networkidle");
          const created = Promise.withResolvers<void>();
          await ui.route(isKeyList, async (route) => {
            if (route.request().method() !== "GET") {
              await route.fallback();
              return;
            }
            const response = await route.fetch();
            await created.promise;
            await route.fulfill({ response });
          });
          await ui.reload();
          await ui.getByRole("button", { name: "New key" }).click();
          const dialog = ui.getByRole("dialog");
          await dialog.getByLabel("Label").fill("E2E loading key");
          await dialog.getByRole("combobox", { name: "Preset" }).click();
          await ui.getByRole("option", { name: "All access" }).click();
          await dialog.getByRole("button", { name: "Create key" }).click();
          await expect(ui.getByTestId("new-key-value")).toHaveText(/^phx_/u);
          created.resolve();
          await dialog.getByRole("button", { name: "Done" }).click();
          const revoke = ui.getByRole("button", {
            name: "Revoke E2E loading key",
          });
          await expect(revoke).toBeVisible();
          await revoke.click();
          await ui
            .getByRole("dialog")
            .getByRole("button", { name: "Revoke" })
            .click();
          await expect(revoke).toHaveCount(0);
        });
      }),
    );

    it.effect(
      "a read-only key made in the UI reads but can't write until it is given write",
      () =>
        Effect.gen(function* run() {
          const { browser } = yield* Browser;
          const project = yield* E2EProject;
          const page = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          yield* page.goto(`${OPENHAWK_URL}/project/${project.id}/settings`);
          const readKey = yield* page.use(async (ui) => {
            await ui.getByRole("button", { name: "New key" }).click();
            const dialog = ui.getByRole("dialog");
            await dialog.getByLabel("Label").fill("E2E read key");
            await dialog.getByRole("button", { name: "Create key" }).click();
            await expect(dialog.getByRole("alert")).toHaveText(
              "Your personal API key needs at least one scope.",
            );
            await scopeChoice(ui, "Query", "Read").click();
            await scopeChoice(ui, "Person", "Read").click();
            await expect(scopeChoice(ui, "Query", "Write")).toBeDisabled();
            const value = await shownKey(ui);
            await expectScopes(ui, "E2E read key", [
              "Query: Read",
              "Person: Read",
            ]);
            return value;
          });

          const queried = yield* runQuery(readKey);
          expect(queried.status).toBe(200);
          const answer = yield* Schema.decodeUnknownEffect(QueryAnswer)(
            queried.body,
          );
          expect(answer.results).toEqual([[1]]);
          expect((yield* keyRequest(readKey, "GET", "/persons")).status).toBe(
            200,
          );
          expect(yield* deleteNobody(readKey)).toEqual({
            status: 403,
            body: expect.objectContaining({
              detail: "API key missing required scope 'person:write'",
            }),
          });

          yield* page.use(async (ui) => {
            await ui.getByRole("button", { name: "Edit E2E read key" }).click();
            await scopeChoice(ui, "Person", "Write").click();
            await ui
              .getByRole("dialog")
              .getByRole("button", { name: "Save" })
              .click();
            await expectScopes(ui, "E2E read key", [
              "Query: Read",
              "Person: Write",
            ]);
          });
          expect(yield* deleteNobody(readKey)).toEqual({
            status: 202,
            body: expect.objectContaining({ persons_found: 0 }),
          });

          const allKey = yield* page.use(async (ui) => {
            await ui.getByRole("button", { name: "New key" }).click();
            const dialog = ui.getByRole("dialog");
            await dialog.getByLabel("Label").fill("E2E all key");
            await dialog.getByRole("combobox", { name: "Preset" }).click();
            await ui.getByRole("option", { name: "All access" }).click();
            await expect(dialog.getByRole("radiogroup")).toHaveCount(0);
            const value = await shownKey(ui);
            await expectScopes(ui, "E2E all key", ["All access"]);
            return value;
          });
          expect(yield* deleteNobody(allKey)).toEqual({
            status: 202,
            body: expect.objectContaining({ persons_found: 0 }),
          });
          yield* page.use(async (ui) => {
            await revokeByLabel(ui, "E2E read key");
            await revokeByLabel(ui, "E2E all key");
          });
        }),
    );

    it.effect(
      "an edit sends only what it changed, and shows organization access only on keys for every project",
      () =>
        Effect.gen(function* run() {
          const { browser } = yield* Browser;
          const project = yield* E2EProject;
          const page = yield* newPage.pipe(
            Effect.provideService(Playwright.Browser, browser),
          );
          yield* page.goto(`${OPENHAWK_URL}/project/${project.id}/settings`);
          yield* page.use(async (ui) => {
            const made = await ui.request.post(KEYS_URL, {
              headers: { origin: OPENHAWK_URL },
              data: {
                label: "E2E wide key",
                scopes: ["organization:read", "query:write"],
                scoped_teams: [],
                scoped_organizations: [],
              },
            });
            expect(made.status()).toBe(201);
            const { id } = Schema.decodeUnknownSync(CreatedKey)(
              await made.json(),
            );
            await ui.reload();
            await expectScopes(ui, "E2E wide key", [
              "Organization: Read",
              "Query: Read",
            ]);

            await ui.getByRole("button", { name: "New key" }).click();
            await ui
              .getByRole("dialog")
              .getByRole("combobox", { name: "Preset" })
              .click();
            await ui.getByRole("option", { name: "Read-only access" }).click();
            await expect(scopeChoice(ui, "Person", "Read")).toBeChecked();
            await expect(scopeChoice(ui, "Project", "Read")).toBeChecked();
            await expect(
              ui.getByRole("dialog").getByRole("radiogroup", {
                name: "Organization",
              }),
            ).toHaveCount(0);
            await ui
              .getByRole("dialog")
              .getByRole("button", { name: "Cancel" })
              .click();

            await ui.getByRole("button", { name: "Edit E2E wide key" }).click();
            await expect(scopeChoice(ui, "Organization", "Read")).toBeChecked();
            await expect(scopeChoice(ui, "Query", "Read")).toBeChecked();
            const elsewhere = await ui.request.patch(`${KEYS_URL}${id}/`, {
              headers: { origin: OPENHAWK_URL },
              data: { scopes: ["query:read"] },
            });
            expect(elsewhere.status()).toBe(200);
            const dialog = ui.getByRole("dialog");
            await dialog.getByLabel("Label").fill("E2E wide key renamed");
            await dialog.getByRole("button", { name: "Save" }).click();
            await expectScopes(ui, "E2E wide key renamed", ["Query: Read"]);
            await revokeByLabel(ui, "E2E wide key renamed");
          });
        }),
    );
  });
});
