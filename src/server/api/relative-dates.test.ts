import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";

import { decodeCursor, encodeCursor } from "./recording-order.ts";
import { dayEndOf, dayStartOf, momentOf, startOf } from "./relative-dates.ts";

const NOW = Date.parse("2026-12-10T00:31:00.000Z");

const UTC = { now: NOW, timezone: "UTC" };
const from = (text: string) => dayStartOf("date_from", text, UTC);
const to = (text: string) => dayEndOf("date_to", text, UTC);

describe("recording list dates, read as PostHog reads them", () => {
  it.effect(
    "counts text that isn't a date as now, from the start of its day",
    () =>
      Effect.gen(function* test() {
        expect(yield* from("yesterday")).toBe("2026-12-10T00:00:00.000Z");
        expect(yield* from("bananas")).toBe("2026-12-10T00:00:00.000Z");
        expect(yield* from("all")).toBe("2026-12-10T00:00:00.000Z");
        expect(yield* from("-3D")).toBe("2026-12-10T00:00:00.000Z");
        expect(yield* from("-3S h")).toBe("2026-12-10T00:00:00.000Z");
        expect(yield* to("x-12d")).toBe("2026-11-28T23:59:59.999Z");
        expect(yield* from("")).toBe("2026-12-10T00:31:00.000Z");
        expect(yield* to("bananas")).toBe("2026-12-10T23:59:59.999Z");
        expect(yield* to("")).toBe("2026-12-10T00:31:00.000Z");
      }),
  );

  it.effect("moves back by relative amounts, to the hour or the day", () =>
    Effect.gen(function* test() {
      expect(yield* from("-2h")).toBe("2026-12-09T22:00:00.000Z");
      expect(yield* from("-90M")).toBe("2026-12-09T00:00:00.000Z");
      expect(yield* from("-3d")).toBe("2026-12-07T00:00:00.000Z");
      expect(yield* from("+3d")).toBe("2026-12-07T00:00:00.000Z");
      expect(yield* to("-1M")).toBe("2026-12-10T00:30:00.000Z");
      expect(yield* to("-1d")).toBe("2026-12-09T00:31:00.000Z");
    }),
  );

  it.effect(
    "moves to the start or end of a week, month, quarter, year or day",
    () =>
      Effect.gen(function* test() {
        expect(yield* from("wStart")).toBe("2026-12-06T00:00:00.000Z");
        expect(yield* from("-1mStart")).toBe("2026-11-01T00:00:00.000Z");
        expect(yield* from("-1qStart")).toBe("2026-07-01T00:00:00.000Z");
        expect(yield* from("-1yStart")).toBe("2025-01-01T00:00:00.000Z");
        expect(yield* to("-1dEnd")).toBe("2026-12-09T23:59:59.999Z");
        expect(yield* to("-1mEnd")).toBe("2026-11-30T00:31:00.000Z");
        expect(yield* to("-1yEnd")).toBe("2025-12-31T00:31:00.000Z");
      }),
  );

  it.effect("reads calendar dates as whole days, and timestamps as given", () =>
    Effect.gen(function* test() {
      expect(yield* from("2026-12")).toBe("2026-12-01T00:00:00.000Z");
      expect(yield* from("2026-2-3")).toBe("2026-02-03T00:00:00.000Z");
      expect(yield* from("2026-12-09T23:00")).toBe("2026-12-09T23:00:00.000Z");
      expect(yield* from("2026-12-09T23:00:00+01:00")).toBe(
        "2026-12-09T22:00:00.000Z",
      );
      expect(yield* to("2026-12-09")).toBe("2026-12-09T23:59:59.999Z");
      expect(yield* from("2026-02-30")).toBe("2026-12-10T00:00:00.000Z");
    }),
  );

  it.effect("refuses a date before year 1", () =>
    Effect.gen(function* test() {
      expect(Exit.isFailure(yield* Effect.exit(from("-999999y")))).toBe(true);
    }),
  );
});

const decode = (cursor: string) => atob(cursor);

describe("recording list cursor", () => {
  it.effect("reads a cursor without its padding", () =>
    Effect.gen(function* test() {
      const cursor = encodeCursor("duration", { value: 30, sessionId: "s1" });
      expect(cursor).toMatch(/=$/u);
      expect(
        yield* decodeCursor(cursor.replace(/=+$/u, ""), "duration"),
      ).toStrictEqual(yield* decodeCursor(cursor, "duration"));
    }),
  );

  it.effect("refuses a cursor that isn't base64 of UTF-8 JSON", () =>
    Effect.gen(function* test() {
      for (const cursor of [
        "e",
        "e30=e30=",
        btoa('{"order_value": 30, "secondary_value": "\u00FF"}'),
      ]) {
        expect(
          yield* Effect.flip(decodeCursor(cursor, "duration")),
        ).toMatchObject({
          status: 400,
          detail: "Invalid cursor format.",
          attr: "after",
        });
      }
    }),
  );

  it("writes Python's JSON for the order value", () => {
    expect(
      decode(
        encodeCursor("start_time", {
          value: 1_765_000_000_000_000,
          sessionId: "s",
        }),
      ),
    ).toBe(
      '{"order_value": "2025-12-06T05:46:40+00:00", "secondary_value": "s"}',
    );
    expect(
      decode(encodeCursor("activity_score", { value: 100, sessionId: "s" })),
    ).toBe('{"order_value": 100.0, "secondary_value": "s"}');
    expect(
      decode(
        encodeCursor("active_seconds", { value: 0.00002, sessionId: "s" }),
      ),
    ).toBe('{"order_value": 2e-05, "secondary_value": "s"}');
    expect(
      decode(encodeCursor("duration", { value: 30, sessionId: "s" })),
    ).toBe('{"order_value": 30, "secondary_value": "s"}');
  });
});

describe("dates in a project's own timezone", () => {
  const NEW_YORK = { now: NOW, timezone: "America/New_York" };
  const KOLKATA = { now: NOW, timezone: "Asia/Kolkata" };

  it.effect("starts relative days at the project's midnight", () =>
    Effect.gen(function* test() {
      expect(yield* startOf("date_from", "-7d", NEW_YORK)).toBe(
        "2026-12-02T05:00:00.000Z",
      );
      expect(yield* startOf("date_from", "-15M", NEW_YORK)).toBe(
        "2026-12-09T05:00:00.000Z",
      );
      expect(yield* startOf("date_from", "-7d", KOLKATA)).toBe(
        "2026-12-02T18:30:00.000Z",
      );
      expect(yield* startOf("date_from", "-24h", KOLKATA)).toBe(
        "2026-12-09T00:30:00.000Z",
      );
    }),
  );

  it.effect("keeps the project's midnight when the clocks change", () =>
    Effect.gen(function* test() {
      const afterChange = {
        now: Date.parse("2026-11-03T12:00:00.000Z"),
        timezone: "America/New_York",
      };
      expect(yield* startOf("date_from", "-1d", afterChange)).toBe(
        "2026-11-02T05:00:00.000Z",
      );
      expect(yield* startOf("date_from", "-7d", afterChange)).toBe(
        "2026-10-27T04:00:00.000Z",
      );
    }),
  );

  it.effect("reads a time without an offset in the project's timezone", () =>
    Effect.gen(function* test() {
      expect(yield* momentOf("after", "2026-12-09T09:00", NEW_YORK)).toBe(
        "2026-12-09T14:00:00.000Z",
      );
      expect(yield* momentOf("after", "2026-12-09T09:00Z", NEW_YORK)).toBe(
        "2026-12-09T09:00:00.000Z",
      );
      expect(yield* momentOf("after", "-24h", NEW_YORK)).toBe(
        "2026-12-09T00:31:00.000Z",
      );
      expect(yield* dayStartOf("date_from", "2026-12-09", NEW_YORK)).toBe(
        "2026-12-09T05:00:00.000Z",
      );
      expect(yield* dayEndOf("date_to", "2026-12-09", NEW_YORK)).toBe(
        "2026-12-10T04:59:59.999Z",
      );
    }),
  );

  it.effect("counts forward when asked to, as PostHog does for an end", () =>
    Effect.gen(function* test() {
      expect(yield* momentOf("date_to", "-1d", { ...UTC, forward: true })).toBe(
        "2026-12-11T00:31:00.000Z",
      );
    }),
  );
});
