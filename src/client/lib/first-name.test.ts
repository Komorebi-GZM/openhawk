import { expect, it } from "vitest";

import { firstName } from "./first-name.ts";

it.each([
  ["Alex Rivera", "Alex"],
  ["  Alex   Maria Rivera ", "Alex"],
  ["Alex\u00A0Rivera", "Alex"],
  ["alex.rivera", "alex"],
  ["Jo\u00EBlle O'Neil-Smith", "Jo\u00EBlle"],
  ["Rivera, Alex", ""],
  ["Alex Rivera, Jr.", ""],
  ["Alex\u200BRivera", ""],
  ["\u738B\u5C0F\u660E", ""],
  ["Alex", "Alex"],
  ["", ""],
  ["   ", ""],
  ["alex.rivera@example.com", ""],
  ["alex.rivera\uFF20example.com", ""],
  ["Alex <alex.rivera@example.com>", ""],
])("shows %j as %j", (name, shown) => {
  expect(firstName(name)).toBe(shown);
});
