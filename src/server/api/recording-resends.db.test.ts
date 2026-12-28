import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { byWindow, parseBlock } from "../../client/api/recordings.ts";
import { recordingsByDay } from "../../shared/recordings-by-day.ts";
import { ReplayStore } from "../storage/replay-store.ts";
import { enforceRetention } from "../storage/retention.ts";
import { bucketSymbolStore, SymbolStore } from "../storage/symbol-store.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { clickAt, recorder } from "../testing/recorder.ts";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const ONCE = "0193f6d2-7c1e-7000-8000-000000000001";
const TWICE = "0193f6d2-7c1e-7000-8000-000000000002";
const LATE = "0193f6d2-7c1e-7000-8000-000000000003";

const twoSnapshots = () => {
  const at = Date.now() - MINUTE;
  const moves = (from: number, count: number) =>
    Array.from({ length: count }, (_unused, index) => ({
      type: 3,
      data: {
        source: 1,
        positions: [{ x: index, y: 1, id: 1, timeOffset: 0 }],
      },
      timestamp: at + from + index,
    }));
  return {
    first: {
      uuid: ONCE,
      frames: [
        { type: 4, data: { href: "https://a.test/" }, timestamp: at },
        { type: 2, data: {}, timestamp: at + 1 },
        ...clickAt(at + 2),
        ...moves(3, 11),
      ],
    },
    second: {
      uuid: TWICE,
      frames: [...clickAt(at + 1000), ...moves(1001, 14)],
    },
  };
};

const sentTwice = Effect.gen(function* () {
  const { record, files, ...rest } = yield* recorder;
  const now = Date.now();
  const at = now + 7 * HOUR - MINUTE;
  const frames = [
    { type: 4, data: { href: "https://a.test/" }, timestamp: at },
    { type: 2, data: {}, timestamp: at + 5 },
    { type: 3, data: { source: 2, type: 2 }, timestamp: at + 1000 },
    { type: 3, data: { source: 5 }, timestamp: at + 2000 },
    {
      type: 6,
      data: {
        plugin: "rrweb/console@1",
        payload: { level: "error", payload: ["x"] },
      },
      timestamp: at + 3000,
    },
  ];
  yield* record("once", now + 7 * HOUR, frames, ONCE);
  yield* record("twice", now + 7 * HOUR, frames, TWICE);
  yield* record("twice", now + 7 * HOUR - MINUTE, frames, TWICE);
  expect([files("once"), files("twice")]).toEqual([1, 2]);
  return { ...rest, files };
});

const sentOften = Effect.gen(function* () {
  const recordings = yield* sentTwice;
  const { files, fold, upload } = recordings;
  const { first, second } = twoSnapshots();
  const now = Date.now();
  for (const snapshots of [
    [first],
    [first, second],
    [second, first],
    [second],
    [second],
  ]) {
    yield* upload("reordered", now, snapshots);
    yield* fold;
  }
  yield* upload("reordered", now, [{ ...second, uuid: LATE }]);
  expect(files("reordered")).toBe(5);
  expect(
    yield* portableSql(
      "select uuid from session_recording_blocks where session_id = 'reordered'",
    ),
  ).toHaveLength(2);
  return recordings;
});

const swept = ({
  replays,
}: Pick<Effect.Success<typeof sentTwice>, "replays">) =>
  enforceRetention(new Date()).pipe(
    Effect.provideService(ReplayStore, replays),
    Effect.provideService(SymbolStore, bucketSymbolStore(memoryBucket())),
  );

const Numbers = Schema.Struct({
  start_time: Schema.String,
  end_time: Schema.String,
  recording_duration: Schema.Finite,
  active_seconds: Schema.Finite,
  click_count: Schema.Finite,
  keypress_count: Schema.Finite,
  console_error_count: Schema.Finite,
});
const numbers = Schema.decodeUnknownSync(Numbers);
const sizes = Schema.decodeUnknownSync(
  Schema.Struct({ total_size: Schema.Finite, event_count: Schema.Finite }),
);
const listed = Schema.decodeUnknownSync(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({ id: Schema.String, ...Numbers.fields }),
    ),
  }),
);
onEachDatabase("Recordings sent again", (it) => {
  for (const [how, sent] of [
    ["the same again", ["AB", "AB"]],
    ["in another order", ["AB", "BA"]],
    ["one by one", ["AB", "A", "B"]],
    ["twice in one request", ["AAB"]],
  ] as const) {
    it.effect(`count and give each snapshot once, sent ${how}`, () =>
      Effect.gen(function* () {
        const { fold, played, read, upload } = yield* recorder;
        const both = twoSnapshots();
        const now = Date.now();
        for (const names of sent) {
          yield* upload(
            "resent",
            now,
            Array.from(names, (name) =>
              name === "A" ? both.first : both.second,
            ),
          );
          yield* fold;
        }
        const counts = { click_count: 2, mouse_activity_count: 27 };
        expect((yield* read("resent/")).body).toMatchObject({
          ...counts,
          event_count: 29,
        });
        expect(listed((yield* read("")).body).results).toMatchObject([
          { id: "resent", click_count: 2 },
        ]);
        expect((yield* played("resent")).trim().split("\n")).toHaveLength(29);
      }),
    );
  }

  it.effect("play a snapshot once that came again with a new one", () =>
    Effect.gen(function* () {
      const { fold, played, read, upload } = yield* recorder;
      const { first, second } = twoSnapshots();
      const now = Date.now();
      for (const snapshots of [[first], [first, second]]) {
        yield* upload("grown", now, snapshots);
        yield* fold;
      }
      expect((yield* read("grown/")).body).toMatchObject({
        click_count: 2,
        event_count: 29,
      });
      const [window, ...others] = byWindow(parseBlock(yield* played("grown")));
      expect(others).toEqual([]);
      expect(window?.events.map(({ timestamp }) => timestamp)).toEqual(
        [...first.frames, ...second.frames].map(({ timestamp }) => timestamp),
      );
    }),
  );

  it.effect("count a snapshot once when the clock was set in between", () =>
    Effect.gen(function* () {
      const { fold, read, upload } = yield* recorder;
      const { first, second } = twoSnapshots();
      const now = Date.now();
      yield* upload("reset", now, [first]);
      yield* fold;
      yield* upload("reset", now - 20 * MINUTE, [first, second]);
      yield* fold;
      expect((yield* read("reset/")).body).toMatchObject({
        click_count: 2,
        event_count: 29,
      });
    }),
  );

  it.effect("fold after a snapshot took the UUID of a stored upload", () =>
    Effect.gen(function* () {
      const { fold, read, upload } = yield* recorder;
      const { first, second } = twoSnapshots();
      const now = Date.now();
      yield* upload("taken", now, [first, second]);
      yield* fold;
      const [stored] = yield* Effect.map(
        portableSql("select uuid from session_recording_blocks"),
        Schema.decodeUnknownSync(
          Schema.Array(Schema.Struct({ uuid: Schema.String })),
        ),
      );
      yield* upload("taken", now, [{ ...first, uuid: stored?.uuid }]);
      yield* upload("next", now, [second]);
      yield* fold;
      expect((yield* read("next/")).body).toMatchObject({ event_count: 15 });
    }),
  );

  it.effect("keep a request of 2,000 snapshots whole", () =>
    Effect.gen(function* () {
      const { fold, read, upload } = yield* recorder;
      const now = Date.now();
      const snapshots = Array.from({ length: 2000 }, (_unused, index) => ({
        uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
        frames: clickAt(now - MINUTE + index),
      }));
      yield* upload("many", now, snapshots);
      yield* fold;
      yield* upload("many", now, snapshots.toReversed());
      yield* fold;
      expect((yield* read("many/")).body).toMatchObject({
        click_count: 2000,
        event_count: 2000,
      });
    }),
  );

  it.effect("count a request once that was sent again a minute off", () =>
    Effect.gen(function* () {
      const { ask, read } = yield* sentTwice;
      const { body: single } = yield* read("once/");
      const { body: resent } = yield* read("twice/");
      const once = numbers(single);
      expect(once).toMatchObject({
        click_count: 1,
        keypress_count: 1,
        console_error_count: 1,
      });
      expect(numbers(resent)).toEqual(once);
      expect(sizes(resent)).toEqual(sizes(single));
      const { results } = listed((yield* read("")).body);
      expect(
        results.toSorted((left, right) => left.id.localeCompare(right.id)),
      ).toEqual([
        { id: "once", ...once },
        { id: "twice", ...once },
      ]);
      const { body } = yield* ask("query/", "POST", {
        query: { kind: "HogQLQuery", query: recordingsByDay(7) },
      });
      expect(body).toMatchObject({ results: [[expect.any(String), 2]] });
      const { body: sources } = yield* read("twice/snapshots");
      expect(sources).toMatchObject({ sources: [{ blob_key: "0" }] });
    }),
  );

  for (const [what, remove] of [
    [
      "recording",
      ({ ask }: Effect.Success<typeof sentOften>) =>
        Effect.forEach(["twice", "reordered"], (session) =>
          ask(`session_recordings/${session}/`, "DELETE"),
        ),
    ],
    [
      "person",
      ({ ask }: Effect.Success<typeof sentOften>) =>
        ask("persons/bulk_delete/", "POST", {
          distinct_ids: ["ann"],
          delete_recordings: true,
        }),
    ],
    [
      "project",
      ({ replays }: Effect.Success<typeof sentOften>) =>
        replays.deleteProjectPage(1),
    ],
    [
      "retention",
      (recordings: Effect.Success<typeof sentOften>) =>
        Effect.gen(function* () {
          const old = new Date(Date.now() - 32 * 24 * HOUR).toISOString();
          yield* portableSql(
            `update session_recordings set first_timestamp = '${old}'`,
          );
          return yield* swept(recordings);
        }),
    ],
  ] as const) {
    it.effect(`leave no second file behind: ${what}`, () =>
      Effect.gen(function* () {
        const recordings = yield* sentOften;
        yield* remove(recordings);
        yield* recordings.fold;
        yield* swept(recordings);
        expect([
          recordings.files("twice"),
          recordings.files("reordered"),
        ]).toEqual([0, 0]);
      }),
    );
  }
});
