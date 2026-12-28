import { expect, layer } from "@effect/vitest";
import { Effect, Result } from "effect";

import { call, testApp } from "../testing/app.ts";
import { v1 } from "../testing/intake-fixture.ts";
import { capturedLogs, logged } from "../testing/logs.ts";
import { date, setup, token } from "../testing/pipeline-sink.fixtures.ts";
import {
  decodeStreamRecord,
  MAX_STREAM_ROW_BYTES,
  streamRowBytes,
} from "./stream-record.ts";

const uuid = (last: number) => `0193f6d2-7c1e-7000-8000-00000000000${last}`;
const event = (last: number, name: string, properties: object = {}) => ({
  uuid: uuid(last),
  event: name,
  distinct_id: "u",
  timestamp: date,
  properties,
});
const good = event(1, "good");
const badGroupSet = event(2, "$groupidentify", {
  $group_type: "org",
  $group_key: "acme",
  $group_set: "not an object",
});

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

const exception = (frames: number) => ({
  type: "RangeError",
  value: "Maximum call stack size exceeded",
  stacktrace: {
    type: "raw",
    frames: Array.from({ length: frames }, (_value, index) => ({
      platform: "node:javascript",
      function: `f${index}`,
      filename: "app.js",
      lineno: index,
      colno: 1,
      in_app: true,
    })),
  },
});

layer(testApp)("a batch holding one odd event", (it) => {
  for (const path of ["/batch/", "/e/", "/capture/", "/i/v0/e/"]) {
    it.effect(`${path} stores both when a group key is long`, () =>
      Effect.gen(function* () {
        const target = setup();
        const $groups = { org: "k".repeat(1700) };
        const answer = yield* post(target, path, [
          good,
          event(2, "odd", { $groups }),
        ]);
        expect(answer).toMatchObject({ status: 200, body: { status: "Ok" } });
        const rows = target.pages.flat();
        expect(rows.map((row) => row.event)).toEqual(["good", "odd"]);
        expect(JSON.parse(rows[1]?.properties ?? "")).toMatchObject({
          $groups,
        });
      }),
    );

    it.effect(`${path} stores both when one carries snapshot data`, () =>
      Effect.gen(function* () {
        const target = setup();
        const answer = yield* post(target, path, [
          event(2, "odd", { $snapshot_data: [{ type: 3 }] }),
          good,
        ]);
        expect(answer.status).toBe(200);
        expect(target.pages.flat().map((row) => row.event)).toEqual([
          "odd",
          "good",
        ]);
      }),
    );

    it.effect(`${path} drops only a $groupidentify whose set is text`, () =>
      Effect.gen(function* () {
        const target = setup();
        const logs = capturedLogs();
        const answer = yield* logs.capture(
          post(target, path, [badGroupSet, good]),
        );
        expect(answer.status).toBe(200);
        expect(target.pages.flat().map((row) => row.event)).toEqual(["good"]);
        const dropped = logs.lines.filter((line) =>
          line.includes("invalid_group_set"),
        );
        expect(dropped).toEqual([expect.stringContaining('"count":1')]);
      }),
    );
  }

  it.effect("/s/ still refuses an event that isn't a snapshot", () =>
    Effect.gen(function* () {
      const target = setup();
      const properties = {
        $session_id: "s",
        $snapshot_data: [{ type: 3, timestamp: 1 }],
      };
      const answer = yield* post(target, "/s/", [
        event(1, "$snapshot", properties),
        event(2, "odd", properties),
      ]);
      expect(answer.status).toBe(400);
      expect(target.pages).toEqual([]);
      expect(target.bucket.objects.size).toBe(0);
    }),
  );

  it.effect.each([
    ["11 exceptions", 11, 1],
    ["51 exceptions", 51, 1],
    ["101 frames", 1, 101],
    ["3,000 frames", 1, 3000],
  ] as const)("stores an error of %s whole", ([, count, frames]) =>
    Effect.gen(function* () {
      const target = setup();
      const list = Array.from({ length: count }, () => exception(frames));
      const answer = yield* post(target, "/batch/", [
        good,
        event(2, "$exception", { $exception_list: list }),
      ]);
      expect(answer.status).toBe(200);
      const [stored, error] = target.pages.flat();
      expect(stored?.event).toBe("good");
      expect(error?.fingerprint).toMatch(/^[\da-f]{64}$/u);
      expect(JSON.parse(error?.properties ?? "")).toMatchObject({
        $exception_list: list,
      });
    }),
  );

  it.effect("stores 41 errors of 100 frames in one batch", () =>
    Effect.gen(function* () {
      const target = setup();
      const errors = Array.from({ length: 41 }, () => ({
        ...event(2, "$exception", { $exception_list: [exception(100)] }),
        uuid: undefined,
      }));
      const answer = yield* post(target, "/batch/", [good, ...errors]);
      expect(answer.status).toBe(200);
      expect(target.pages.flat()).toHaveLength(42);
    }),
  );

  it.effect.each([
    ["key of 401 characters", "org", "k".repeat(401), false],
    ["key of 201 emoji", "org", "😀".repeat(201), false],
    ["type of 401 characters", "t".repeat(401), "acme", false],
    ["key and type of 400", "t".repeat(400), "😀".repeat(200), true],
  ] as const)(
    "decides a $groupidentify with a %s on its own",
    ([, $group_type, $group_key, kept]) =>
      Effect.gen(function* () {
        const target = setup();
        const answer = yield* post(target, "/batch/", [
          event(2, "$groupidentify", { $group_type, $group_key }),
          good,
        ]);
        expect(answer.status).toBe(200);
        expect(target.pages.flat().map((row) => row.event)).toEqual(
          kept ? ["$groupidentify", "good"] : ["good"],
        );
      }),
  );

  it.effect("/i/v1/ stores the same odd events and reports each", () =>
    Effect.gen(function* () {
      const target = setup();
      const batch = [
        good,
        event(2, "$exception", {
          $exception_list: Array.from({ length: 51 }, () => exception(1)),
        }),
        event(3, "$exception", { $exception_list: [exception(3000)] }),
        event(4, "odd", { $groups: { org: "k".repeat(1700) } }),
        event(5, "odd", { $snapshot_data: [{ type: 3 }] }),
        { ...badGroupSet, uuid: uuid(6) },
      ];
      const answer = yield* v1(
        JSON.stringify({ created_at: date, batch }),
        target.sink,
      );
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({
        results: {
          [uuid(1)]: { result: "ok" },
          [uuid(2)]: { result: "ok" },
          [uuid(3)]: { result: "ok" },
          [uuid(4)]: { result: "ok" },
          [uuid(5)]: { result: "ok" },
          [uuid(6)]: { result: "drop", details: "invalid_group_set" },
        },
      });
      expect(target.pages.flat().map((row) => row.uuid)).toEqual(
        [1, 2, 3, 4, 5].map((last) => uuid(last)),
      );
    }),
  );

  it.effect(
    "logs every event that is too big, before and after enrichment",
    () =>
      Effect.gen(function* () {
        const target = setup();
        const logs = capturedLogs();
        const answer = yield* logs.capture(
          post(target, "/batch/", [
            event(2, "raw", { pad: "x".repeat(1_100_000) }),
            event(3, "row", { pad: String.raw`\"`.repeat(240_000) }),
            good,
          ]),
        );
        expect(answer.status).toBe(413);
        expect(target.pages.flat().map((row) => row.event)).toEqual(["good"]);
        expect(
          logs.lines.filter((line) => line.includes("event_too_large")),
        ).toHaveLength(2);
      }),
  );

  it.effect("/i/v1/ names an event that grows too big in storage", () =>
    Effect.gen(function* () {
      const target = setup();
      const send = (pad: string) =>
        v1(
          JSON.stringify({
            created_at: date,
            batch: [good, event(2, "big", { pad })],
          }),
          target.sink,
        );
      yield* send("");
      const [, row] = target.pages.pop() ?? [];
      const bare = streamRowBytes(
        Result.getOrThrow(
          decodeStreamRecord({
            ...row,
            properties: row?.properties.replace(/,"\$sent_at":"[^"]*"/u, ""),
          }),
        ),
      );
      const answer = yield* send("p".repeat(MAX_STREAM_ROW_BYTES - bare + 1));
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({
        results: {
          [uuid(1)]: { result: "ok" },
          [uuid(2)]: { result: "drop", details: "event_too_big" },
        },
      });
      expect(target.pages.flat().map((stored) => stored.event)).toEqual([
        "good",
      ]);
    }),
  );

  it.effect("still answers 503 when the good event can't be stored", () =>
    Effect.gen(function* () {
      const target = setup();
      target.state.failAt = 1;
      const answer = yield* post(target, "/batch/", [badGroupSet, good]);
      expect(answer.status).toBe(503);
    }),
  );

  const batch = [good, event(2, "second")];
  const recording = event(2, "$snapshot", {
    token,
    $session_id: "s",
    $snapshot_data: [{ timestamp: Date.parse(date), type: 3 }],
  });
  it.effect.each([
    ["/batch/", { api_key: token, batch }, { broken: 1n }, 2],
    ["/i/v1/", { created_at: date, batch }, { broken: 1n }, 2],
    ["/s/", [recording], { $snapshot_data: [{ timestamp: 1, broken: 1n }] }, 1],
  ] as const)(
    "%s answers 503 when a check itself breaks, and a resend stores all",
    ([path, sent, broken, stored]) =>
      logged((logs) =>
        Effect.gen(function* () {
          const { bucket, pages, sink } = setup();
          const body = JSON.stringify(sent);
          const send = (target: typeof sink) =>
            path === "/i/v1/"
              ? v1(body, target)
              : call(path, { method: "POST", body }, { sink: target });
          const refused = yield* send({
            write: (events, options) =>
              sink.write(
                events.map((item) =>
                  item.uuid === uuid(2)
                    ? { ...item, properties: { ...item.properties, ...broken } }
                    : item,
                ),
                options,
              ),
          });
          expect(refused.status).toBe(503);
          expect(refused.headers["retry-after"]).toBe("1");
          expect(pages).toEqual([]);
          expect(bucket.objects.size).toBe(0);
          expect(
            logs.filter(
              (line) =>
                line.includes("server_error") && line.includes("TypeError"),
            ),
          ).toHaveLength(1);
          expect((yield* send(sink)).status).toBe(200);
          expect(pages.flat()).toHaveLength(stored);
        }),
      ),
  );
});
