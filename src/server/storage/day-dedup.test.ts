import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  FENCES,
  NO_FENCE,
  RANGES,
  makeLake,
  sortedRows,
} from "../testing/day-dedup-fixture.ts";
import {
  SEEDS,
  bounds,
  closeLakes,
  load,
  oracle,
  range,
  readDaily,
  shownAll,
} from "../testing/day-dedup-oracle.ts";

afterEach(closeLakes);

describe("daily event deduplication", () => {
  it.each(SEEDS)("matches the reference calculation for seed %i", (seed) => {
    const rows = makeLake(seed, 400);
    const lake = load(rows);
    for (const fences of [FENCES, NO_FENCE]) {
      for (const span of RANGES) {
        const query = range(...span);
        const read = sortedRows(
          readDaily(lake, fences, query, bounds(...span)),
        );
        expect(read).toEqual(shownAll(oracle(rows, fences, true, span)));
        expect(sortedRows(readDaily(lake, fences, query))).toEqual(read);
        expect(read).toEqual(
          expect.arrayContaining(shownAll(oracle(rows, fences, false, span))),
        );
      }
    }
  });
});
