import type { PanelTemplate } from "./templates.ts";
import { TEMPLATES } from "./templates.ts";

export const template = (kind: string): PanelTemplate => {
  const found = TEMPLATES.find((each) => each.kind === kind);
  if (found === undefined) {
    throw new Error(`no ${kind} template`);
  }
  return found;
};
