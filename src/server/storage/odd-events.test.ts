import { expect, layer } from "@effect/vitest";
import { Effect, Result } from "effect";

import { call, testApp } from "../testing/app.ts";
import { v1 } from "../testing/intake-fixture.ts";
import { date, setup, token } from "../testing/pipeline-sink.fixtures.ts";
import { parseInfo } from "./stream-replay.ts";

const uuid = (last: number) => `0193f6d2-7c1e-7000-8000-00000000000${last}`;
const event = (last: number, name: string, properties: object = {}) => ({
  uuid: uuid(last),
  event: name,
  distinct_id: "u",
  timestamp: date,
  properties,
});
const good = event(1, "good");

const post = (
  { sink }: ReturnType<typeof setup>,
  path: string,
  batch: readonly object[],
) =>
  call(
    path,
    { method: "POST", body: JSON.stringify({ api_key: token, batch }) },
    { sink },
  );

const failure = (value: string) =>
  event(2, "$exception", {
    $exception_list: [{ type: "X", value }],
  });
const stored = (value: string) =>
  Effect.gen(function* () {
    const target = setup();
    const answer = yield* post(target, "/batch/", [good, failure(value)]);
    expect(answer.status).toBe(200);
    const [, row] = target.pages.flat();
    const properties: unknown = JSON.parse(row?.properties ?? "");
    return { fingerprint: row?.fingerprint, properties };
  });

const snapshot = (last: number, $session_id: string, type: number) =>
  event(last, "$snapshot", {
    $session_id,
    $snapshot_data: [{ type, timestamp: Date.parse(date) }],
  });

layer(testApp)("odd events PostHog stores", (it) => {
  it.effect("cuts an error's message only when it would not fit", () =>
    Effect.gen(function* () {
      const fits = "a".repeat(450_000);
      expect((yield* stored(fits)).properties).toMatchObject({
        $exception_list: [{ value: fits }],
        $exception_values: [fits],
      });
      for (const [long, cut] of [
        ["a".repeat(500_000), `${"a".repeat(9997)}...`],
        ["a".repeat(900_000), `${"a".repeat(9997)}...`],
        ["😀".repeat(200_000), `${"😀".repeat(2499)}...`],
        [`\uFEFF${"a".repeat(500_000)}`, `\uFEFF${"a".repeat(9994)}...`],
      ] as const) {
        const first = yield* stored(long);
        expect(first.properties).toMatchObject({
          $exception_list: [{ type: "X", value: cut }],
          $exception_values: [cut],
        });
        expect(first.fingerprint).toMatch(/^[\da-f]{64}$/u);
        expect((yield* stored(long)).fingerprint).toBe(first.fingerprint);
      }
    }),
  );

  it.effect("groups by the part of a long message that PostHog counts", () =>
    Effect.gen(function* () {
      const prefix = "a".repeat(500_000);
      const left = yield* stored(`${prefix} left`);
      const right = yield* stored(`${prefix} right`);
      expect(left).toEqual(right);
      expect((yield* stored("a left")).fingerprint).not.toBe(
        (yield* stored("a right")).fingerprint,
      );
    }),
  );

  it.effect("cuts a long $exception_message with no exception list", () =>
    Effect.gen(function* () {
      const target = setup();
      const answer = yield* post(target, "/batch/", [
        good,
        event(2, "$exception", { $exception_message: "a".repeat(500_000) }),
      ]);
      expect(answer.status).toBe(200);
      const [, row] = target.pages.flat();
      const cut = `${"a".repeat(9997)}...`;
      expect(JSON.parse(row?.properties ?? "")).toMatchObject({
        $exception_message: cut,
        $exception_values: [cut],
      });
    }),
  );

  it.effect("/i/v1/ stores an error whose message is very long", () =>
    Effect.gen(function* () {
      const target = setup();
      const answer = yield* v1(
        JSON.stringify({
          created_at: date,
          batch: [good, failure("a".repeat(900_000))],
        }),
        target.sink,
      );
      expect(answer.body).toEqual({
        results: {
          [uuid(1)]: { result: "ok" },
          [uuid(2)]: { result: "ok" },
        },
      });
      expect(target.pages.flat()).toHaveLength(2);
    }),
  );

  it.effect.each([
    ["1,700 characters", "n".repeat(1700), "n".repeat(200)],
    ["150 emoji", "😀".repeat(150), "😀".repeat(100)],
    ["half an emoji at the cut", `${"a".repeat(199)}😀`, "a".repeat(199)],
    ["200 characters", "n".repeat(200), "n".repeat(200)],
    ["only spaces", "   ", "   "],
    ["$recording_info", "$recording_info", "$recording_info"],
  ] as const)("stores an event named %s", ([, name, kept]) =>
    Effect.gen(function* () {
      const target = setup();
      const answer = yield* post(target, "/batch/", [good, event(2, name)]);
      expect(answer.status).toBe(200);
      expect(target.pages.flat().map((row) => [row.event, row.kind])).toEqual([
        ["good", "event"],
        [kept, "event"],
      ]);
    }),
  );

  it.effect("stores an event whose uuid is all zeros", () =>
    Effect.gen(function* () {
      const target = setup();
      const zeros = "00000000-0000-0000-0000-000000000000";
      const answer = yield* post(target, "/batch/", [
        good,
        { ...event(2, "odd"), uuid: zeros },
      ]);
      expect(answer.status).toBe(200);
      expect(target.pages.flat().map((row) => row.uuid)).toEqual([
        uuid(1),
        zeros,
      ]);
    }),
  );

  it.effect("/s/ keeps a snapshot with a bad session in the first one", () =>
    Effect.gen(function* () {
      const target = setup();
      const answer = yield* post(target, "/s/", [
        snapshot(1, "first", 3),
        snapshot(2, "../bad", 4),
        snapshot(3, "second", 3),
      ]);
      expect(answer.status).toBe(200);
      expect(
        target.pages
          .flat()
          .map((row) => [
            row.session_id,
            Result.getOrThrow(parseInfo(row.properties)).snapshots.map(
              ({ eventCount }) => eventCount,
            ),
          ]),
      ).toEqual([
        ["first", [1, 1]],
        ["second", [1]],
      ]);
    }),
  );

  it.effect("/s/ refuses a request whose first session is bad", () =>
    Effect.gen(function* () {
      const target = setup();
      const answer = yield* post(target, "/s/", [
        snapshot(1, "../bad", 3),
        snapshot(2, "first", 3),
      ]);
      expect(answer.status).toBe(400);
      expect(target.pages).toEqual([]);
    }),
  );
});
