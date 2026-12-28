import { expect, it } from "@effect/vitest";

import { swapChanges, swapped } from "./tile-moves.ts";

const at = (x: number, y: number, w: number, h: number) => ({
  sm: { x, y, w, h },
});

const wide = { id: 1, layouts: at(0, 0, 12, 3) };
const left = { id: 2, layouts: at(0, 3, 4, 8) };
const right = { id: 3, layouts: at(4, 3, 8, 8) };

it("trades the places of two charts and sends only those two", () => {
  const swap = { behind: 1, ahead: 3 };
  expect(swapped([wide, left, right], swap)).toEqual([right, left, wide]);
  expect(swapChanges([wide, left, right], swap)).toEqual([
    { id: 3, layouts: wide.layouts },
    { id: 1, layouts: right.layouts },
  ]);
});

it("changes nothing when one of the charts is gone", () => {
  const swap = { behind: 1, ahead: 9 };
  expect(swapped([wide, left], swap)).toEqual([wide, left]);
  expect(swapChanges([wide, { id: 4, layouts: {} }], swap)).toEqual([]);
});

it("changes nothing when the charts are already in the wanted order", () => {
  const swap = { ahead: 1, behind: 3 };
  expect(swapped([wide, left, right], swap)).toEqual([wide, left, right]);
  expect(swapChanges([wide, left, right], swap)).toEqual([]);
});

it("gives a chart without a place one below the others", () => {
  expect(
    swapChanges([wide, left, { id: 4, layouts: {} }, { id: 5, layouts: {} }], {
      behind: 2,
      ahead: 5,
    }),
  ).toEqual([
    { id: 5, layouts: left.layouts },
    { id: 4, layouts: at(0, 11, 6, 5) },
    { id: 2, layouts: at(6, 11, 6, 5) },
  ]);
});

it("moves only the charts down that would cover another", () => {
  const under = { id: 6, layouts: at(0, 0, 12, 4) };
  const far = { id: 7, layouts: at(0, 40, 12, 4) };
  expect(
    swapChanges([wide, under, left, right, far], { behind: 1, ahead: 6 }),
  ).toEqual([
    { id: 6, layouts: at(0, 0, 12, 3) },
    { id: 1, layouts: at(0, 3, 12, 4) },
    { id: 2, layouts: at(0, 7, 4, 8) },
    { id: 3, layouts: at(4, 7, 8, 8) },
  ]);
});

it("moves charts whose saved place is incomplete or too wide, and leaves the rest", () => {
  const partial = { id: 7, layouts: { sm: { x: 6, y: 0 } } };
  const tooWide = { id: 8, layouts: at(0, 5, 20, 4) };
  const last = { id: 9, layouts: at(0, 9, 4, 8) };
  expect(
    swapChanges([partial, tooWide, last], { behind: 7, ahead: 8 }),
  ).toEqual([
    { id: 8, layouts: at(6, 0, 6, 5) },
    { id: 7, layouts: at(0, 5, 12, 4) },
  ]);
});

it("closes the gaps of a board with no room left below", () => {
  const lowest = { id: 7, layouts: at(0, 1_000_000, 12, 5) };
  expect(
    swapChanges([wide, left, right, lowest, { id: 8, layouts: {} }], {
      behind: 2,
      ahead: 3,
    }),
  ).toEqual([
    { id: 3, layouts: left.layouts },
    { id: 2, layouts: right.layouts },
    { id: 7, layouts: at(0, 11, 12, 5) },
    { id: 8, layouts: at(0, 16, 6, 5) },
  ]);
  const high = { id: 7, layouts: at(0, 1_000_000, 12, 300_000) };
  expect(
    swapChanges([wide, left, right, high, { id: 8, layouts: {} }], {
      behind: 2,
      ahead: 3,
    }).slice(2),
  ).toEqual([
    { id: 7, layouts: at(0, 11, 12, 300_000) },
    { id: 8, layouts: at(0, 300_011, 6, 5) },
  ]);
  const tall = [1, 2, 3, 4].map((id) => ({
    id,
    layouts: at(0, 1_000_000, 12, 1_000_000),
  }));
  expect(swapChanges(tall, { behind: 1, ahead: 2 })).toEqual([
    { id: 2, layouts: at(0, 0, 12, 250_000) },
    { id: 1, layouts: at(0, 250_000, 12, 250_000) },
    { id: 3, layouts: at(0, 500_000, 12, 250_000) },
    { id: 4, layouts: at(0, 750_000, 12, 250_000) },
  ]);
});
