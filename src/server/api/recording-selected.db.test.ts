import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { onEachDatabase } from "../testing/databases.ts";
import { recorder } from "../testing/recorder.ts";
import { seedRecording } from "../testing/recordings.ts";

const HOUR = 3_600_000;
const Page = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({ id: Schema.String, matches_filters: Schema.Boolean }),
  ),
});

const opened = Effect.gen(function* () {
  const { read } = yield* recorder;
  for (const [session, distinctId, hoursAgo] of [
    ["new", "ann", 1],
    ["next", "bob", 2],
    ["old", "ann", 240],
    ["expired", "ann", 960],
  ] as const) {
    yield* seedRecording(session, {
      distinctId,
      start: new Date(Date.now() - hoursAgo * HOUR).toISOString(),
    });
  }
  return (asked: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const { status, body } = yield* read(
        `?${new URLSearchParams(asked).toString()}`,
      );
      expect(status, JSON.stringify(asked)).toBe(200);
      const { results } = yield* Schema.decodeUnknownEffect(Page)(body);
      return results.map((each) => [each.id, each.matches_filters]);
    });
});

onEachDatabase("A selected recording", (it) => {
  it.effect("comes first, marked when the filters leave it out", () =>
    Effect.gen(function* () {
      const list = yield* opened;
      const all = [
        ["new", true],
        ["next", true],
      ];
      expect(yield* list({ session_recording_id: "old" })).toEqual([
        ["old", false],
        ...all,
      ]);
      expect(yield* list({ session_recording_id: "next" })).toEqual(
        all.toReversed(),
      );
      expect(
        yield* list({ session_recording_id: "next", distinct_ids: '["ann"]' }),
      ).toEqual([
        ["next", false],
        ["new", true],
      ]);
      expect(yield* list({ session_recording_id: "expired" })).toEqual(all);
      expect(yield* list({ session_recording_id: "missing" })).toEqual(all);
    }),
  );

  it.effect("keeps its place among the recordings asked for by ID", () =>
    Effect.gen(function* () {
      const list = yield* opened;
      expect(
        yield* list({
          session_recording_id: "next",
          session_ids: '["new","next"]',
        }),
      ).toEqual([
        ["new", true],
        ["next", true],
      ]);
      expect(
        yield* list({ session_recording_id: "old", session_ids: '["new"]' }),
      ).toEqual([
        ["old", false],
        ["new", true],
      ]);
      expect(
        yield* list({ session_recording_id: "new", session_ids: "[]" }),
      ).toEqual([["new", false]]);
    }),
  );
});
