import { afterEach, describe, expect, it } from "@effect/vitest";

import { LAKE_EVENTS } from "../../cloud/lake/lake.ts";
import { DAY, NO_FENCE, fence, iso } from "../testing/day-dedup-fixture.ts";
import {
  ALL,
  COUNT,
  MIDNIGHT,
  bounds,
  closeLakes,
  countOf,
  event,
  load,
  range,
  readDaily,
} from "../testing/day-dedup-oracle.ts";
import { BUILD, pinOf } from "../testing/identity-build-db-states.ts";
import { insertBuildRows } from "../testing/identity-build.ts";
import { scopedEvents } from "./basin-scope.ts";
import { aliasRows, sentinelRow } from "./identity-build.ts";

afterEach(closeLakes);

const cutoff = MIDNIGHT - DAY;
const fences = [fence("gone", cutoff, MIDNIGHT)];
const span = [MIDNIGHT, MIDNIGHT + DAY] as const;
const original = event({ at: cutoff - 20 * DAY, distinct_id: "gone" });
const retry = event({ at: MIDNIGHT + 1, distinct_id: "renamed" });

describe("erasure across UTC days", () => {
  it("hides a renamed retry even when the original lands late and is older than the retention floor", () => {
    const lake = load([
      retry,
      { ...original, ingest: iso(MIDNIGHT + DAY) },
      { ...original, ingest: iso(MIDNIGHT + 2 * DAY) },
      { ...retry, event: "signup" },
    ]);
    expect(
      readDaily(lake, fences, range(...span), bounds(...span)).map(
        (row) => row["event"],
      ),
    ).toEqual(["signup"]);
    expect(readDaily(lake, fences, ALL)).toHaveLength(1);
  });

  it("preserves earlier winners and independent keys across days in the same project", () => {
    const lake = load([
      original,
      retry,
      event({ at: cutoff - 21 * DAY }),
      event({ at: MIDNIGHT, event: "other" }),
      event({ at: MIDNIGHT + DAY, event: "other" }),
    ]);
    expect(
      readDaily(lake, [fence("gone", cutoff, cutoff - 30 * DAY)], ALL)
        .map((row) => row["event"])
        .toSorted((left, right) => String(left).localeCompare(String(right))),
    ).toEqual(["other", "other", "visit"]);
  });

  it("does not use another project's copy or a personless dropped row as erasure evidence", () => {
    const lake = load([
      original,
      retry,
      {
        ...original,
        event: "$identify",
        properties: '{"$process_person_profile":false}',
      },
      { ...retry, event: "$identify" },
    ]);
    lake.db.exec(
      `DELETE FROM ${LAKE_EVENTS} WHERE project_id = 1 AND event = 'visit' AND distinct_id = 'gone'`,
    );
    expect(countOf(readDaily(lake, fences, COUNT))).toBe(2);
  });

  it("favors erasure when a renamed copy has exactly the same receipt time", () => {
    const lake = load([
      original,
      { ...retry, received_at: original.received_at, ingest: iso(MIDNIGHT) },
    ]);
    expect(readDaily(lake, fences, ALL)).toEqual([]);
  });

  it.each([0, 1])(
    "uses the pinned erasure in identity batch %i, including copies before the query range",
    (batch) => {
      const lake = load([original, retry, { ...retry, event: "other" }]);
      insertBuildRows(lake.db, [
        sentinelRow(1, BUILD, 0),
        ...(batch === 0 ? [] : [sentinelRow(1, BUILD, batch)]),
        ...aliasRows(
          1,
          BUILD,
          batch,
          {
            distinctId: "gone",
            cutoff: iso(cutoff),
            entry: null,
          },
          batch > 0,
        ),
      ]);
      const build = { ...pinOf(lake, batch), hasErasures: true };
      const sql = scopedEvents(1, NO_FENCE, range(...span), {
        personKeys: [],
        build,
        range: bounds(...span),
      });
      expect(lake.query(sql).map((row) => row["event"])).toEqual(["other"]);
      expect(
        sql.slice(
          sql.indexOf("AS erased_uuid"),
          sql.indexOf(") AS erased_keys"),
        ),
      ).not.toContain("__ingest_ts");
      expect(
        scopedEvents(1, NO_FENCE, COUNT, {
          personKeys: [],
          build: { ...build, hasErasures: false },
        }),
      ).not.toContain("erased_keys");
      expect(
        countOf(
          lake.query(
            scopedEvents(1, NO_FENCE, COUNT, { personKeys: [], build }),
          ),
        ),
      ).toBe(1);
    },
  );
});
