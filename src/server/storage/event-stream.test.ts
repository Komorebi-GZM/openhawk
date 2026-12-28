import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { pipelineEventStream } from "../../stacks/cloudflare/event-stream.ts";
import type { EventStreamUnderTest } from "./event-stream.contract.ts";
import { eventStreamContract } from "./event-stream.contract.ts";
import { EventStreamUnavailable } from "./event-stream.ts";
import type { StreamRecord } from "./stream-record.ts";

const pipeline = (landed: StreamRecord[]) => ({
  send: async (records: StreamRecord[]) => {
    await Promise.resolve();
    landed.push(...structuredClone(records));
  },
});

const pipelines: EventStreamUnderTest = {
  open: Effect.sync(() => {
    const landed: StreamRecord[] = [];
    return {
      stream: pipelineEventStream(pipeline(landed)),
      down: pipelineEventStream({
        send: () => Promise.reject(new Error("pipeline is unavailable")),
      }),
      received: Effect.sync(() => landed),
    };
  }),
};

describe.each([["a Pipelines binding (stand-in)", pipelines]])(
  "EventStream on %s",
  (_name, under) => {
    eventStreamContract(under);
  },
);

describe("the Pipelines layer", () => {
  it.effect("fails an append that the binding throws on or answers oddly", () =>
    Effect.gen(function* () {
      const bindings = [
        {
          send: (): Promise<void> => {
            throw new Error("no such stream");
          },
        },
        {
          send: async (): Promise<void> => {
            const reply: unknown = await Promise.resolve({ success: false });
            // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
            return reply as void;
          },
        },
      ];
      const failures = yield* Effect.forEach(bindings, (binding) =>
        Effect.flip(pipelineEventStream(binding).append([])),
      );
      expect(
        failures.map((failure) => [
          failure instanceof EventStreamUnavailable,
          String(failure.cause),
        ]),
      ).toEqual([
        [true, "Error: no such stream"],
        [true, "Error: Unexpected stream response"],
      ]);
    }),
  );
});
