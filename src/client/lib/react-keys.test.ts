import { describe, expect, it } from "@effect/vitest";

import { withKeys } from "./react-keys";

describe("withKeys", () => {
  it("gives repeated items different keys", () => {
    expect(
      withKeys(["a.ts:1", "b.ts:2", "a.ts:1"], (frame) => frame).map(
        ({ key }) => key,
      ),
    ).toStrictEqual(["a.ts:1#0", "b.ts:2#0", "a.ts:1#1"]);
  });

  it("keeps a key when other items come before it", () => {
    const [first] = withKeys(["b.ts:2"], (frame) => frame);
    const second = withKeys(["a.ts:1", "b.ts:2"], (frame) => frame)[1];
    expect(second?.key).toBe(first?.key);
  });
});
