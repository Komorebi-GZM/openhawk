import type { CaptureEvent } from "./bookshop-events.ts";
import type { Cell, ModelParams, Row } from "./bookshop-model.ts";
import { DAY_MS, shoppingModels } from "./bookshop-model.ts";
import type { BookshopQuery } from "./bookshop-queries.ts";
import { wishlistModels } from "./wishlist-model.ts";

export const UNORDERED: ReadonlySet<string> = new Set([
  "copiesByShopDay",
  "copiesByShop",
]);

export const expectedRows = (
  item: BookshopQuery,
  events: readonly CaptureEvent[],
  nowMs: number,
): Cell[][] => {
  const model = shoppingModels[item.name] ?? wishlistModels[item.name];
  if (model === undefined) {
    throw new Error(`No model for ${item.name}`);
  }
  const rows: Row[] = events.map((event) => ({
    event: event.event,
    distinctId: event.distinct_id,
    ms: Date.parse(event.timestamp),
    properties: event.properties,
  }));
  const params: ModelParams = item;
  return model({
    rows,
    since: (days) => nowMs - days * DAY_MS,
    params,
  });
};
