import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import type { ProjectedEvent } from "./rows.ts";
import { toRows } from "./rows.ts";

const event = (
  name: string,
  properties: Record<string, unknown> = {},
  fingerprint: string | null = null,
): ProjectedEvent => ({
  fingerprint,
  token: "phc_a",
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: name,
  distinctId: "user-1",
  properties,
  timestamp: "2026-12-07T12:00:00.000Z",
  receivedAt: "2026-12-07T12:00:01.000Z",
});

describe("toRows", () => {
  it.effect("makes an issue only from an exception with a fingerprint", () =>
    Effect.gen(function* test() {
      const properties = {
        $exception_list: [
          {
            type: "TypeError",
            value: "boom",
            stacktrace: { type: "raw", frames: [{}] },
          },
        ],
      };
      expect(
        (yield* toRows(event("$exception", properties, "stored"))).issue,
      ).toMatchObject({
        fingerprint: "stored",
        name: "TypeError",
        description: "boom",
      });
      expect(
        (yield* toRows(event("$exception", properties))).issue,
      ).toBeUndefined();
      expect(
        (yield* toRows(event("a", properties, "stored"))).issue,
      ).toBeUndefined();
    }),
  );

  it.effect("cuts a sent issue title to 255 bytes, and only takes text", () =>
    Effect.gen(function* test() {
      const { issue } = yield* toRows(
        event(
          "$exception",
          {
            $exception_list: [{ type: "TypeError", value: "boom" }],
            $issue_name: "é".repeat(200),
            $issue_description: 7,
          },
          "stored",
        ),
      );
      expect(issue).toMatchObject({
        name: `${"é".repeat(126)}...`,
        description: "boom",
      });
    }),
  );

  for (const name of ["$snapshot", "$$heatmap"]) {
    it.effect(`keeps ${name} out of events and persons`, () =>
      Effect.gen(function* test() {
        expect(yield* toRows(event(name, { $set: { plan: "pro" } }))).toEqual({
          projectable: false,
          groupTypes: [],
        });
      }),
    );
  }

  it.effect("makes no person when $process_person_profile is false", () =>
    Effect.gen(function* test() {
      const rows = yield* toRows(
        event("a", { $process_person_profile: false, $set: { plan: "pro" } }),
      );
      expect(rows.projectable).toBe(true);
      expect(rows.ops).toBeUndefined();
    }),
  );

  it.effect("makes no person and no group type from an AI event", () =>
    Effect.gen(function* test() {
      expect(
        yield* toRows(
          event("$ai_generation", {
            $set: { plan: "pro" },
            $groups: { company: "acme" },
          }),
        ),
      ).toEqual({ projectable: true, groupTypes: [] });
    }),
  );

  it.effect("takes person updates from events but not from exceptions", () =>
    Effect.gen(function* test() {
      expect(
        (yield* toRows(
          event("a", { $set: { plan: "pro" }, $set_once: { plan: "free" } }),
        )).ops,
      ).toEqual({ set: { plan: "pro" }, setOnce: {}, unset: [] });
      expect(
        (yield* toRows(event("$exception", { $set: { plan: "x" } }))).ops,
      ).toBeUndefined();
    }),
  );
});
