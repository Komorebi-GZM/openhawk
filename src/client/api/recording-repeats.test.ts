import { expect, it } from "@effect/vitest";

import { byWindow, parseBlock } from "./recordings.ts";

const line = (type: number, timestamp: number, data: unknown) =>
  JSON.stringify(["a", { type, timestamp, data }]);

it("plays events stored twice once, and different ones of the same time", () => {
  const stored = [
    line(2, 10, { node: {} }),
    line(3, 20, { source: 1 }),
    line(3, 20, { source: 2 }),
  ];
  const later = line(3, 30, { source: 1 });
  const events = parseBlock([...stored, ...stored, later].join("\n"));
  expect(byWindow(events).map((tab) => tab.events)).toEqual([
    parseBlock([...stored, later].join("\n")).map(({ event }) => event),
  ]);
});
