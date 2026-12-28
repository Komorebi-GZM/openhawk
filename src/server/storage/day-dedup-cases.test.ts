import { afterEach, describe, expect, it } from "@effect/vitest";

import { LAKE_EVENTS } from "../../cloud/lake/lake.ts";
import {
  DAY,
  FENCES,
  NO_FENCE,
  T0,
  fence,
  iso,
} from "../testing/day-dedup-fixture.ts";
import {
  COUNT,
  MIDNIGHT,
  bounds,
  closeLakes,
  dailyCount,
  event,
  load,
  range,
  readDaily,
} from "../testing/day-dedup-oracle.ts";
import {
  FUTURE_CLAMP_MS,
  INGEST_CLOCK_MARGIN_MS,
  scopedEvents,
} from "./basin-scope.ts";

afterEach(closeLakes);

const NIGHT = MIDNIGHT;
const AROUND: readonly [number, number] = [NIGHT - DAY, NIGHT + DAY];

describe("event timestamps and retries", () => {
  it("retry across midnight: count once per UTC date", () => {
    const lake = load([
      event({ at: NIGHT - 10_000 }),
      event({ at: NIGHT + 5000, properties: '{"retry":true}' }),
    ]);
    const spans = [[NIGHT - DAY, NIGHT], [NIGHT, NIGHT + DAY], AROUND] as const;
    expect([
      ...spans.map((span) => dailyCount(lake, NO_FENCE, span)),
      dailyCount(lake, NO_FENCE),
    ]).toEqual([1, 1, 2, 2]);
  });

  it("a repeated uuid in one batch counts once, another event name twice", () => {
    const first = event({ at: NIGHT });
    const lake = load([
      first,
      { ...first, request_index: 1, properties: '{"second":true}' },
      { ...first, request_index: 2, event: "signup" },
    ]);
    expect(dailyCount(lake, NO_FENCE)).toBe(2);
    expect(
      readDaily(lake, NO_FENCE, range(...AROUND), bounds(...AROUND))
        .map((row) => Number(row["request_index"]))
        .toSorted((left, right) => left - right),
    ).toEqual([0, 2]);
  });

  it("an identical redelivery counts once", () => {
    const first = event({ at: NIGHT });
    const lake = load([first, { ...first, ingest: iso(NIGHT + 60_000) }]);
    expect(dailyCount(lake, NO_FENCE)).toBe(1);
    expect(dailyCount(lake, NO_FENCE, [NIGHT, NIGHT + DAY])).toBe(1);
  });

  it("copies that differ only in properties count once, and the first to land shows", () => {
    const first = event({
      at: NIGHT,
      properties: '{"copy":"z"}',
      ingest: iso(NIGHT + 1000),
    });
    const second = {
      ...first,
      properties: '{"copy":"a"}',
      ingest: iso(NIGHT + 2000),
    };
    const lake = load([second, first]);
    lake.db.exec(
      `UPDATE ${LAKE_EVENTS} SET session_id = json_extract(properties, '$.copy')`,
    );
    expect(
      readDaily(lake, NO_FENCE, range(...AROUND), bounds(...AROUND)).map(
        (row) => row["properties"],
      ),
    ).toEqual(['{"copy":"z"}']);
  });

  it("the fold's winner is a later receipt: show the earliest receipt", () => {
    const early = event({
      at: NIGHT,
      properties: '{"copy":0}',
      ingest: iso(NIGHT + 5000),
    });
    const later = event({
      at: NIGHT,
      received_at: iso(NIGHT + 2000),
      properties: '{"copy":1}',
      ingest: iso(NIGHT + 3000),
    });
    const lake = load([later, early]);
    expect(
      readDaily(lake, NO_FENCE, range(...AROUND), bounds(...AROUND)).map(
        (row) => row["properties"],
      ),
    ).toEqual(['{"copy":0}']);
  });

  it("a six-month backfill is visible on its day", () => {
    const now = T0 + 200 * DAY;
    const lake = load([event({ at: now, timestamp: iso(now - 182 * DAY) })]);
    expect(dailyCount(lake, NO_FENCE, [now - 182 * DAY, now - 181 * DAY])).toBe(
      1,
    );
  });
});

describe("erasure and retention", () => {
  const fences = [fence("u3", NIGHT + DAY / 2, T0 - 100 * DAY)];

  it("an erased copy plus a same-day retry after the cutoff stays hidden", () => {
    const lake = load([
      event({ at: NIGHT + DAY / 4, distinct_id: "u3" }),
      event({
        at: NIGHT + DAY / 4,
        received_at: iso(NIGHT + (3 * DAY) / 4),
        distinct_id: "u3",
      }),
    ]);
    expect(dailyCount(lake, fences)).toBe(0);
    expect(dailyCount(lake, fences, [NIGHT, NIGHT + DAY])).toBe(0);
  });

  it.each([
    ["next day", DAY],
    ["four days later", 4 * DAY],
  ])(
    "%s: a retry stays hidden outside the day of the erased original",
    (_name, gap) => {
      const lake = load([
        event({ at: NIGHT + DAY / 4, distinct_id: "u3" }),
        event({ at: NIGHT + DAY / 4 + gap, distinct_id: "u3" }),
      ]);
      expect(dailyCount(lake, fences)).toBe(0);
      expect(dailyCount(lake, fences, [NIGHT + gap, NIGHT + gap + DAY])).toBe(
        0,
      );
    },
  );

  it("an expired first copy does not hide a later-day retry", () => {
    const floor = [fence("nobody", T0 - 100 * DAY, NIGHT)];
    const lake = load([
      event({ at: NIGHT - 10_000 }),
      event({ at: NIGHT + 5000, properties: '{"retry":true}' }),
    ]);
    expect(dailyCount(lake, floor)).toBe(1);
  });

  it("an expired first copy still hides a same-day retry (the floor applies after the rank)", () => {
    const floor = [fence("nobody", T0 - 100 * DAY, NIGHT + DAY / 2)];
    const lake = load([
      event({ at: NIGHT + DAY / 4 }),
      event({ at: NIGHT + (3 * DAY) / 4, properties: '{"retry":true}' }),
    ]);
    expect(dailyCount(lake, floor)).toBe(0);
    expect(dailyCount(lake, floor, [NIGHT + DAY / 2, NIGHT + DAY])).toBe(0);
  });
});

describe("UTC date bounds", () => {
  it("filters whole UTC days and an ingest floor 23h + 24h below them, with no upper ingest bound", () => {
    const sql = scopedEvents(1, NO_FENCE, COUNT, {
      range: bounds(NIGHT + 3_600_000, NIGHT + 2 * 3_600_000),
    });
    expect(sql).toContain(
      `PARTITION BY project_id, uuid, event, CAST(timestamp AS DATE)`,
    );
    expect(sql).toContain(`timestamp >= CAST('${iso(NIGHT)}' AS TIMESTAMP)`);
    expect(sql).toContain(
      `timestamp < CAST('${iso(NIGHT + DAY)}' AS TIMESTAMP)`,
    );
    expect(sql).toContain(
      `__ingest_ts >= CAST('${iso(NIGHT - FUTURE_CLAMP_MS - INGEST_CLOCK_MARGIN_MS)}' AS TIMESTAMP)`,
    );
    expect(sql).not.toMatch(
      /__ingest_ts <|CAST\(timestamp AS TIMESTAMP\) [<>]/u,
    );
  });

  it("starts at the floor's day when the range is older or absent, and ignores an invalid bound", () => {
    const floorDay = T0 + 5 * DAY;
    for (const scope of [
      undefined,
      { lower: iso(T0 - 90 * DAY) },
      { lower: "not a time" },
      { lower: "-020000-01-01T00:00:00.000Z" },
    ]) {
      const sql = scopedEvents(1, FENCES, COUNT, { range: scope });
      expect(sql).toContain(
        `timestamp >= CAST('${iso(floorDay)}' AS TIMESTAMP)`,
      );
      expect(sql).not.toContain("timestamp < CAST(");
    }
  });

  it("drops only rows that cannot be in range: the latest-ingested copy that still has timestamp >= the day", () => {
    const floor = NIGHT - FUTURE_CLAMP_MS - INGEST_CLOCK_MARGIN_MS;
    const lake = load([
      event({
        at: NIGHT,
        received_at: iso(NIGHT - FUTURE_CLAMP_MS),
        ingest: iso(floor),
      }),
    ]);
    const hour: readonly [number, number] = [NIGHT, NIGHT + 3_600_000];
    expect(dailyCount(lake, NO_FENCE, hour)).toBe(1);
    lake.db.exec(`UPDATE ${LAKE_EVENTS} SET __ingest_ts = '${iso(floor - 1)}'`);
    expect(dailyCount(lake, NO_FENCE, hour)).toBe(0);
  });
});
