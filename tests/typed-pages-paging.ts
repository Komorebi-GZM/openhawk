import type { Page } from "@playwright/test";
import { expect } from "effect-playwright/test";

const stepsOf = (rows: readonly string[]): string[] =>
  rows
    .slice(1)
    .map((text) => /step-\d\d/u.exec(text)?.[0] ?? "")
    .filter((name) => name !== "");

export const pagesFrom = async (
  ui: Page,
  seen: readonly string[][],
): Promise<readonly string[][]> => {
  const events = ui.getByRole("table", { name: "Events" });
  const next = ui.getByLabel("Next page", { exact: true });
  const shown = [
    ...seen,
    stepsOf(await events.getByRole("row").allInnerTexts()),
  ];
  if (await next.isDisabled()) {
    return shown;
  }
  await next.click();
  await expect(events.getByRole("row").nth(1)).not.toContainText(
    shown.at(-1)?.[0] ?? "",
  );
  return pagesFrom(ui, shown);
};
