import { describe, expect, it } from "@effect/vitest";
import { Console, Effect } from "effect";

import { decodePage } from "./basin-page.ts";
import { warnRejectedRows } from "./rejected-rows.ts";
import type { StreamRecord } from "./stream-record.ts";
import { WarningThrottle } from "./warning-throttle.ts";

const instant = "2026-12-20T01:02:03.000Z";
const row: StreamRecord = {
  project_id: 9,
  uuid: "0193f6d2-7c1e-7000-8000-000000000001",
  event: "click",
  distinct_id: "secret-person@example.com",
  timestamp: instant,
  received_at: instant,
  session_id: null,
  kind: "event",
  properties: JSON.stringify({ email: "secret-person@example.com" }),
  request_index: 0,
};
const next = { table: "catalog", parent: "9", child: null, offset: 0 };

describe("rejected-row warnings", () => {
  it.effect(
    "logs one console.warn object per reason, without the rows' payload or ids",
    () =>
      Effect.gen(function* test() {
        const seen: unknown[][] = [];
        const recorder: Console.Console = {
          ...globalThis.console,
          warn: (...args: unknown[]) => {
            seen.push(args);
          },
        };
        const page = yield* Effect.fromResult(
          decodePage(
            [
              row,
              { ...row, properties: "{" },
              { ...row, event: "x".repeat(1601) },
            ],
            next,
            "9",
            512,
          ),
        );
        expect(page.rejected?.reasons).toHaveLength(2);
        yield* warnRejectedRows(
          page.rejected?.reasons ?? [],
          new WarningThrottle(),
        ).pipe(Effect.provideService(Console.Console, recorder));
        expect(seen).toEqual([
          [{ event: "basin_rejected_row", reason: "stream_record", count: 2 }],
        ]);
        const logged = JSON.stringify(seen);
        expect(logged).not.toContain("secret-person");
        expect(logged).not.toContain(row.uuid);
      }),
  );
});
