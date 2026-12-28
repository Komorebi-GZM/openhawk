import type { Page } from "@playwright/test";
import { expect } from "effect-playwright/test";

export const LOADING = '[aria-label="Loading"], [aria-busy="true"]';

export const loaded = async (ui: Page) => {
  await expect(ui.locator(LOADING)).toHaveCount(0);
};
