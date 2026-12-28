import type { Page } from "@playwright/test";

export const dateRange = (ui: Page) =>
  ui.getByRole("combobox", { name: "Date range" });

export const pickDateRange = async (ui: Page, name: string) => {
  await dateRange(ui).click();
  await ui.getByRole("option", { name }).click();
};
