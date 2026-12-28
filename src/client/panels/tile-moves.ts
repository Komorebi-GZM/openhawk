import { Option, Schema } from "effect";

import { GRID_COLUMNS, layoutAt, MAX_CELL, TILE } from "@/shared/tile-layout";

export type Direction = "left" | "right" | "up" | "down";

export interface Move {
  readonly direction: Direction;
  readonly to: number;
}

export const movesFrom = (
  at: number,
  count: number,
  columns: number,
): readonly Move[] => {
  const column = at % columns;
  const moves: readonly (Move & { readonly inRow: boolean })[] = [
    { direction: "left", to: at - 1, inRow: column > 0 },
    { direction: "right", to: at + 1, inRow: column < columns - 1 },
    { direction: "up", to: at - columns, inRow: true },
    { direction: "down", to: at + columns, inRow: true },
  ];
  return moves
    .filter(({ to, inRow }) => inRow && to >= 0 && to < count)
    .map(({ direction, to }) => ({ direction, to }));
};

interface Place {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface Placeable {
  readonly id: number;
  readonly layouts: unknown;
}

const decodeLayouts = Schema.decodeUnknownOption(
  Schema.Struct({
    sm: Schema.Struct({
      x: Schema.optionalKey(Schema.Finite),
      y: Schema.Finite,
      w: Schema.optionalKey(Schema.Finite),
      h: Schema.optionalKey(Schema.Finite),
    }),
  }),
);

const savedPlace = ({ layouts }: Placeable): Place | undefined => {
  const saved = Option.getOrUndefined(decodeLayouts(layouts))?.sm;
  if (saved === undefined) {
    return undefined;
  }
  const { x = 0, y, w = TILE.w, h = TILE.h } = saved;
  const width = Math.min(w, GRID_COLUMNS);
  return { x: Math.min(x, GRID_COLUMNS - width), y, w: width, h };
};

const overlap = (one: Place, other: Place): boolean =>
  one.x < other.x + other.w &&
  other.x < one.x + one.w &&
  one.y < other.y + other.h &&
  other.y < one.y + one.h;

const below = (place: Place, settled: readonly Place[]): Place => {
  const blocking = settled.find((other) => overlap(other, place));
  return blocking === undefined
    ? place
    : below({ ...place, y: blocking.y + blocking.h }, settled);
};

const spaced = (places: readonly Place[]): readonly Place[] => {
  const settled: Place[] = [];
  for (const place of places) {
    const before = settled.at(-1) ?? { x: -1, y: 0 };
    const first = before.x < place.x ? before.y : before.y + 1;
    settled.push(below({ ...place, y: Math.max(place.y, first) }, settled));
  }
  return settled;
};

const placesOf = (tiles: readonly Placeable[]): readonly Place[] => {
  const saved = tiles.flatMap((tile) => savedPlace(tile) ?? []);
  const bottom = Math.max(0, ...saved.map(({ y, h }) => y + h));
  const places = spaced(
    tiles.map(
      (_tile, at) => saved[at] ?? layoutAt(at - saved.length, bottom).sm,
    ),
  );
  const fits = (each: readonly Place[]) => each.every(({ y }) => y <= MAX_CELL);
  if (fits(places)) {
    return places;
  }
  const closed = spaced(places.map(({ x, w, h }) => ({ x, y: 0, w, h })));
  if (fits(closed)) {
    return closed;
  }
  const tallest = Math.floor(MAX_CELL / tiles.length);
  return spaced(
    places.map(({ x, w, h }) => ({ x, y: 0, w, h: Math.min(h, tallest) })),
  );
};

const isAt = (tile: Placeable, { x, y, w, h }: Place): boolean => {
  const saved = savedPlace(tile);
  return saved?.x === x && saved.y === y && saved.w === w && saved.h === h;
};

export interface Swap {
  readonly ahead: number;
  readonly behind: number;
}

export const swapped = <Tile extends { readonly id: number }>(
  tiles: readonly Tile[],
  { ahead, behind }: Swap,
): readonly Tile[] => {
  const from = tiles.findIndex(({ id }) => id === behind);
  const to = tiles.findIndex(({ id }) => id === ahead);
  const last = tiles[to];
  const first = tiles[from];
  if (first === undefined || last === undefined || to < from) {
    return tiles;
  }
  return tiles.with(from, last).with(to, first);
};

export const swapChanges = (tiles: readonly Placeable[], swap: Swap) => {
  const order = swapped(tiles, swap);
  if (order === tiles) {
    return [];
  }
  const places = placesOf(tiles);
  return order.flatMap((tile, at) => {
    const sm = places[at];
    return sm === undefined || isAt(tile, sm)
      ? []
      : [{ id: tile.id, layouts: { sm } }];
  });
};
