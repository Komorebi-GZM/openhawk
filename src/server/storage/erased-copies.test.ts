import { afterEach, describe, expect, it } from "@effect/vitest";

import type { LakeRow } from "../testing/day-dedup-fixture.ts";
import { DAY, T0, fence, iso } from "../testing/day-dedup-fixture.ts";
import {
  closeLakes,
  dailyCount,
  event,
  load,
} from "../testing/day-dedup-oracle.ts";
import { erasedRows } from "./erased-rows.ts";

afterEach(closeLakes);

const CUTOFF = T0 + 20 * DAY;
const RETRY = CUTOFF + 60_000;
const FLOOR = T0 - 100 * DAY;

const deletedAt = (cutoff: number) => {
  const erased = erasedRows(
    [{ projectId: 1, distinctId: "ann", through: iso(cutoff) }],
    [],
  );
  return {
    fences: [fence("ann", cutoff, FLOOR)],
    stored: (rows: readonly LakeRow[]) =>
      rows.filter(
        (row) =>
          erased.projectOf({
            ...row,
            project_id: 1,
            received_at: new Date(row.received_at),
          }) === null,
      ),
  };
};

const first = event({ at: CUTOFF - DAY, distinct_id: "ann" });
const again = (distinctId: string) => ({
  ...first,
  distinct_id: distinctId,
  received_at: iso(RETRY),
  ingest: iso(RETRY + 2000),
});

describe("an event sent again after its person was deleted", () => {
  it.each(["ann", "bob"])(
    "shows once the first copy is erased, sent as %s",
    (distinctId) => {
      const copy = again(distinctId);
      const { fences, stored } = deletedAt(CUTOFF);
      expect(dailyCount(load([first, copy]), fences)).toBe(0);
      expect(stored([first, copy])).toEqual([copy]);
      expect(dailyCount(load([copy]), fences)).toBe(1);
    },
  );

  it("is hidden and erased when the person's events are deleted again", () => {
    const { fences, stored } = deletedAt(RETRY + 1000);
    expect(dailyCount(load([again("ann")]), fences)).toBe(0);
    expect(stored([again("ann")])).toEqual([]);
  });
});
