import { describe, expect, it } from "@effect/vitest";

import { initialSeverity } from "./severity.ts";

const withMechanism = (handled: unknown) => ({
  $exception_list: [{ type: "Error", mechanism: { handled } }],
});

describe("initialSeverity", () => {
  it("guesses from the exception level, as PostHog's ingestion does", () => {
    expect(initialSeverity({ $exception_level: "fatal" })).toBe("critical");
    expect(initialSeverity({ $exception_level: "Critical" })).toBe("critical");
    expect(initialSeverity({ $exception_level: "warning" })).toBe("medium");
    expect(initialSeverity({ $exception_level: "WARN" })).toBe("medium");
    for (const level of ["info", "log", "debug", "trace"]) {
      expect(initialSeverity({ $exception_level: level })).toBe("low");
    }
    expect(initialSeverity({ $exception_level: "notice" })).toBeNull();
    expect(initialSeverity({ $exception_level: "constructor" })).toBeNull();
    expect(initialSeverity({ $exception_level: "toString" })).toBeNull();
    expect(initialSeverity({ $exception_level: 3 })).toBeNull();
    expect(initialSeverity({})).toBeNull();
  });

  it("splits error by whether the first exception was handled", () => {
    const error = { $exception_level: "error" };
    expect(initialSeverity({ ...error, ...withMechanism(false) })).toBe("high");
    expect(initialSeverity({ ...error, ...withMechanism(true) })).toBe(
      "medium",
    );
    expect(initialSeverity({ ...error, ...withMechanism("no") })).toBeNull();
    expect(initialSeverity(error)).toBeNull();
    expect(initialSeverity(withMechanism(false))).toBeNull();
    expect(
      initialSeverity({
        ...error,
        $exception_list: [
          { type: "A" },
          { type: "B", mechanism: { handled: false } },
        ],
      }),
    ).toBeNull();
  });

  it("takes the event's own $issue_severity first, in any case", () => {
    expect(
      initialSeverity({ $issue_severity: "LOW", $exception_level: "fatal" }),
    ).toBe("low");
    expect(
      initialSeverity({ $issue_severity: "urgent", $exception_level: "fatal" }),
    ).toBe("critical");
    expect(initialSeverity({ $issue_severity: 1 })).toBeNull();
  });
});
