import { describe, expect, it } from "@effect/vitest";

import cases from "./iso8601-time-0.3.55.fixture.json" with { type: "json" };
import { offsetDateTime } from "./iso8601.ts";

const millisecondsOf = (nanos: string | null): number | undefined => {
  if (nanos === null) {
    return undefined;
  }
  const value = BigInt(nanos);
  const millis = value / 1_000_000n;
  return Number(value % 1_000_000n < 0n ? millis - 1n : millis);
};

describe("offsetDateTime", () => {
  it("parses as the time crate 0.3.55 parses an OffsetDateTime with Iso8601::DEFAULT", () => {
    const parsed = cases.map(([input]) => [input, offsetDateTime(input ?? "")]);
    expect(parsed).toEqual(
      cases.map(([input, nanos]) => [input, millisecondsOf(nanos ?? null)]),
    );
  });
});
