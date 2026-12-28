import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Scope } from "effect";

import { EventStreamUnavailable } from "./event-stream.ts";
import type { EventStream } from "./event-stream.ts";
import type { StreamRecord } from "./stream-record.ts";

export interface EventStreamUnderTest {
  readonly open: Effect.Effect<
    {
      readonly stream: EventStream["Service"];
      readonly down: EventStream["Service"];
      readonly received: Effect.Effect<readonly StreamRecord[]>;
    },
    never,
    Scope.Scope
  >;
}

const LARGEST_APPEND_BYTES = 983_000;

const event = (index: number, properties = "{}"): StreamRecord => ({
  kind: "event",
  request_index: index,
  project_id: 11,
  uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
  event: "$pageview",
  distinct_id: "user-1",
  properties,
  timestamp: "2026-12-21T10:00:00.123Z",
  received_at: "2026-12-21T10:00:01.000Z",
  session_id: null,
});

const recording: StreamRecord = {
  ...event(900, '{"note":"caf\u00E9 \u{1F986} \\u0001 \\"quoted\\""}'),
  kind: "recording",
  event: "$recording_info",
  session_id: "session-1",
  fingerprint: "a".repeat(64),
};

const byUuid = (records: readonly StreamRecord[]) =>
  records.toSorted((left, right) => (left.uuid < right.uuid ? -1 : 1));

export const eventStreamContract = (under: EventStreamUnderTest) => {
  const test = (
    name: string,
    body: (
      opened: Effect.Success<EventStreamUnderTest["open"]>,
    ) => Effect.Effect<void, unknown>,
  ) => {
    it.live(
      name,
      () => Effect.scoped(Effect.flatMap(under.open, body)),
      60_000,
    );
  };

  test("delivers every appended record once, with every field as it was sent", ({
    stream,
    received,
  }) =>
    Effect.gen(function* () {
      const first = [event(1), recording, event(2)];
      const second = [event(3, '{"n":1.5}')];
      yield* stream.append(first);
      yield* stream.append(second);
      expect(byUuid(yield* received)).toEqual(byUuid([...first, ...second]));
    }));

  test("keeps every record of appends that run at the same time", ({
    stream,
    received,
  }) =>
    Effect.gen(function* () {
      const batches = Array.from({ length: 20 }, (_item, batch) => [
        event(batch * 2),
        event(batch * 2 + 1),
      ]);
      yield* Effect.forEach(batches, stream.append, {
        concurrency: "unbounded",
        discard: true,
      });
      expect(byUuid(yield* received)).toEqual(byUuid(batches.flat()));
    }));

  test("takes an append as large as capture sends", ({ stream, received }) =>
    Effect.gen(function* () {
      const large = event(
        1,
        JSON.stringify({ padding: "x".repeat(LARGEST_APPEND_BYTES) }),
      );
      yield* stream.append([large]);
      expect(byUuid(yield* received)).toEqual(byUuid([large]));
    }));

  test("fails the append when the stream can't take it", ({ down }) =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(down.append([event(1)]))).toBeInstanceOf(
        EventStreamUnavailable,
      );
    }));
};
