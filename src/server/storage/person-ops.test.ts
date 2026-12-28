import { describe, expect, it } from "@effect/vitest";

import { extractOps } from "./person-ops.ts";

const NO_OPS = { set: {}, setOnce: {}, unset: [] };

describe("person ops", () => {
  it("reads $set, $set_once and both $unset forms; $set shadows $set_once", () => {
    expect(
      extractOps("x", {
        $set: { plan: "pro" },
        $set_once: { plan: "free", source: "ads" },
        $unset: ["old"],
      }),
    ).toEqual({
      set: { plan: "pro" },
      setOnce: { source: "ads" },
      unset: ["old"],
    });
    expect(extractOps("x", { $unset: { gone: true } }).unset).toEqual(["gone"]);
  });

  it("ignores $$heatmap and AI events", () => {
    expect(extractOps("$$heatmap", { $set: { plan: "pro" } })).toEqual(NO_OPS);
    expect(extractOps("$ai_generation", { $unset: ["plan"] })).toEqual(NO_OPS);
  });
});
