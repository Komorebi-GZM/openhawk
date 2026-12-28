import { describe, expect, it } from "vitest";

import { memberBytes } from "./jsonb-size.ts";
import { applyOps } from "./properties.ts";

const LIMIT = 655_360;

const bytesOf = (props: object) => {
  let bytes = 8;
  for (const [key, value] of Object.entries(props)) {
    bytes += memberBytes(key, value);
  }
  return bytes;
};

describe("profile edits near the largest size", () => {
  it("declines an edit exactly when its result is too large", () => {
    const values = [
      1,
      12_345,
      "a",
      "abc",
      [1, "a"],
      { nested: 0.5 },
      true,
      "é",
    ];
    let declined = 0;
    let props: Readonly<Record<string, unknown>> = {
      bulk: "x".repeat(LIMIT - 600),
    };
    for (let turn = 0; turn < 200; turn += 1) {
      const ops = {
        set: { [`k${turn % 37}`]: values[turn % values.length] },
        set_once: {
          [`o${(turn * 7) % 41}`]: values[(turn * 3) % values.length],
        },
        unset: turn % 3 === 0 ? [`k${(turn * 5) % 37}`, `o${turn % 41}`] : [],
      };
      const wanted: Record<string, unknown> = Object.fromEntries(
        Object.entries({ ...ops.set_once, ...props, ...ops.set }).filter(
          ([name]) => !(Object.hasOwn(props, name) && ops.unset.includes(name)),
        ),
      );
      const fits = bytesOf(wanted) <= LIMIT;
      declined += fits ? 0 : 1;
      const next = applyOps(props, [ops], LIMIT);
      expect(Object.keys(next).toSorted()).toEqual(
        Object.keys(fits ? wanted : props).toSorted(),
      );
      props = next;
    }
    expect(declined).toBeGreaterThan(20);
    expect(declined).toBeLessThan(180);
  });
});
