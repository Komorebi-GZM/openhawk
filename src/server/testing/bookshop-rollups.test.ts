import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { loadParser } from "../../cloud/sql/check-query.ts";
import { bookshopQuery } from "../hawkql/testing/bookshop-queries.ts";
import type { Cell } from "../hawkql/unpack.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { runOnStandIn, STAND_IN_PROJECT } from "./query-stand-in.ts";

beforeAll(() => loadParser());

const SHOPS = 350;
const DAYS = 31;
const DAY_MS = 86_400_000;
const TODAY = Date.parse("2026-12-15T00:00:00.000Z");

const shop = (index: number) => `shop-${String(index).padStart(25, "0")}`;
const copiesOf = (shopIndex: number, day: number) =>
  ((shopIndex * 7 + day * 3) % 97) + 0.5;

const event = (
  index: number,
  name: string,
  at: number,
  properties: object,
): StreamRecord => {
  const timestamp = new Date(at).toISOString();
  return {
    project_id: STAND_IN_PROJECT,
    uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
    event: name,
    distinct_id: `user-${index % 977}`,
    properties: JSON.stringify(properties),
    timestamp,
    received_at: timestamp,
    kind: "event",
    session_id: null,
    request_index: 0,
  };
};

const records: StreamRecord[] = [];
const expected = new Map<string, number>();
for (let shopIndex = 0; shopIndex < SHOPS; shopIndex += 1) {
  for (let day = 1; day <= DAYS; day += 1) {
    const at = TODAY - day * DAY_MS + 10 * 3_600_000;
    const copies = copiesOf(shopIndex, day);
    records.push(
      event(records.length, "book bought", at, {
        $groups: { organization: shop(shopIndex) },
        copies,
      }),
    );
    expected.set(
      `${shop(shopIndex)}|${new Date(at).toISOString().slice(0, 10)}`,
      copies,
    );
  }
}
records.push(
  event(records.length, "book bought", TODAY - DAY_MS, {
    $groups: { organization: shop(0) },
    copies: "2",
  }),
  event(records.length + 1, "sample read", TODAY - DAY_MS, {
    $groups: { organization: shop(1) },
    copies: 1000,
  }),
  event(records.length + 2, "book bought", TODAY - 60 * DAY_MS, {
    $groups: { organization: shop(2) },
    copies: 1000,
  }),
);
const bumped = `${shop(0)}|2026-12-14`;
expected.set(bumped, (expected.get(bumped) ?? 0) + 2);

const byShopDay = [...expected]
  .map(([key, copies]): Cell[] => {
    const [shopId = "", day = ""] = key.split("|");
    return [shopId, day, copies];
  })
  .toSorted((left, right) =>
    `${String(left[0])}|${String(left[1])}`.localeCompare(
      `${String(right[0])}|${String(right[1])}`,
    ),
  );

const ORDERED = bookshopQuery("copiesByShopDay", 40).replace(
  "GROUP BY shop, day\n",
  "GROUP BY shop, day ORDER BY copies DESC, shop, day\n",
);

describe("per-shop rollups past Basin's 10,000 rows", () => {
  it.effect("returns every shop and day, packed", () =>
    Effect.gen(function* test() {
      const result = yield* runOnStandIn(
        bookshopQuery("copiesByShopDay", 40),
        records,
      );
      expect(result.compiled.pack).toMatchObject({ limit: 50_000 });
      expect(result.rows).toHaveLength(SHOPS * DAYS);
      expect(result.rows).toEqual(byShopDay);
    }),
  );

  it.effect("keeps the query's own order", () =>
    Effect.gen(function* test() {
      const result = yield* runOnStandIn(ORDERED, records);
      expect(result.compiled.pack).toBeDefined();
      expect(result.rows).toEqual(
        byShopDay.toSorted((left, right) => Number(right[2]) - Number(left[2])),
      );
    }),
  );

  it.effect("returns every shop's total, packed", () =>
    Effect.gen(function* test() {
      const result = yield* runOnStandIn(
        bookshopQuery("copiesByShop"),
        records,
      );
      const totals = new Map<string, number>();
      for (const [shopId, , copies] of byShopDay) {
        totals.set(
          String(shopId),
          (totals.get(String(shopId)) ?? 0) + Number(copies),
        );
      }
      totals.set(shop(2), (totals.get(shop(2)) ?? 0) + 1000);
      expect(result.compiled.pack).toBeDefined();
      expect(result.rows).toEqual(
        [...totals].toSorted(([left], [right]) => left.localeCompare(right)),
      );
    }),
  );
});

const CAPPED_SHOPS = 1650;
const capped: StreamRecord[] = [];
for (let shopIndex = 0; shopIndex < CAPPED_SHOPS; shopIndex += 1) {
  for (let day = 1; day <= DAYS; day += 1) {
    capped.push(
      event(
        capped.length,
        "book bought",
        TODAY - day * DAY_MS + 10 * 3_600_000,
        {
          $groups: { organization: shop(shopIndex) },
          copies: copiesOf(shopIndex, day),
        },
      ),
    );
  }
}

describe("per-shop rollups past the 50,000-row cap", () => {
  it.effect(
    "returns 50,000 of 51,150 shop days",
    () =>
      Effect.gen(function* test() {
        const result = yield* runOnStandIn(
          bookshopQuery("copiesByShopDay", 40),
          capped,
        );
        expect(result.rows).toHaveLength(50_000);
      }),
    { timeout: 30_000 },
  );
});
