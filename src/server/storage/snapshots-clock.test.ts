import { describe, expect, it } from "@effect/vitest";

import type { IngestEvent } from "../ingest/envelope.ts";
import { blockRow } from "./fold-page.ts";
import { toSnapshotChunks } from "./snapshots.ts";

const projects = new Map([
  ["phc_a", 1],
  ["phc_b", 2],
]);

const UUID_A = "0193F6D2-7C1E-7000-8000-00000000000A";

const snapshot = (
  properties: Record<string, unknown>,
  overrides: Partial<IngestEvent> = {},
): IngestEvent => ({
  token: "phc_a",
  uuid: UUID_A,
  event: "$snapshot",
  distinctId: "user-1",
  properties: { $session_id: "s1", $window_id: "w1", ...properties },
  timestamp: "2026-12-07T12:00:00.000Z",
  receivedAt: "2026-12-07T12:00:01.000Z",
  ...overrides,
});

const lines = (body: string): unknown[] =>
  body
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));

describe("toSnapshotChunks with a clock skew, as https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/nodejs/src/ingestion/pipelines/sessionreplay/parse-message-step.ts#L141-L150", () => {
  it.each([
    ["seven hours fast", 7 * 3_600_000 + 4006, 7 * 3_600_000, 420],
    ["22m48s fast, to the nearest five minutes", 1_368_000, 25 * 60_000, 23],
    ["two minutes slow, which rounds to none", -120_000, 0, -2],
    ["seven hours slow", -7 * 3_600_000 + 2000, -7 * 3_600_000, -420],
  ])(
    "times a recording and its frames from a clock %s at server time",
    (_name, clockSkewMs, corrected, minutes) => {
      const received = Date.parse("2026-12-07T12:00:01.000Z");
      const clientStart = received - 1000 + clockSkewMs;
      const data = [
        { type: 2, timestamp: clientStart },
        { type: 3, timestamp: clientStart + 500 },
      ];
      const [chunk] = toSnapshotChunks(
        [snapshot({ $snapshot_data: data }, { clockSkewMs })],
        projects,
      );
      expect(chunk).toMatchObject({
        snapshots: [{ firstMs: clientStart - corrected }],
        startMs: clientStart - corrected,
        endMs: clientStart + 500 - corrected,
      });
      expect(
        Math.abs((chunk?.snapshots[0]?.firstMs ?? Infinity) - received),
      ).toBeLessThan(150_000);
      expect(lines(chunk?.body ?? "")).toEqual(
        data.map(({ type, timestamp }) => [
          "w1",
          {
            type,
            timestamp: timestamp - corrected,
            clock_error_minutes: minutes,
          },
        ]),
      );
      const row =
        chunk === undefined ? undefined : blockRow({ ...chunk, objectKey: "" });
      expect(row?.snapshots[0]?.session_first).toBe(
        new Date(clientStart - corrected).toISOString(),
      );
    },
  );

  it.each([
    [149_999, 0, 2],
    [150_001, 5 * 60_000, 3],
    [-149_999, 0, -2],
    [-150_001, -5 * 60_000, -3],
    [449_999, 5 * 60_000, 7],
    [450_001, 10 * 60_000, 8],
  ])(
    "notes the minutes a clock is off by, which give the correction (%s ms)",
    (clockSkewMs, corrected, minutes) => {
      const timestamp = Date.parse("2026-12-07T12:00:00.000Z") + clockSkewMs;
      const [chunk] = toSnapshotChunks(
        [
          snapshot(
            { $snapshot_data: [{ type: 2, timestamp }] },
            { clockSkewMs },
          ),
        ],
        projects,
      );
      expect(lines(chunk?.body ?? "")).toEqual([
        [
          "w1",
          {
            type: 2,
            timestamp: timestamp - corrected,
            clock_error_minutes: minutes,
          },
        ],
      ]);
    },
  );

  it("leaves frames as they are when the clock is right within half a minute", () => {
    const received = Date.parse("2026-12-07T12:00:01.000Z");
    const data = [{ type: 2, timestamp: received - 1000 }];
    for (const clockSkewMs of [undefined, 0, -29_999, 29_999]) {
      const [chunk] = toSnapshotChunks(
        [
          snapshot(
            { $snapshot_data: data },
            clockSkewMs === undefined ? {} : { clockSkewMs },
          ),
        ],
        projects,
      );
      expect(lines(chunk?.body ?? "")).toEqual([["w1", data[0]]]);
    }
  });

  it.each([
    ["is right", 0, {}],
    ["is seven hours fast", 7 * 3_600_000, { clock_error_minutes: 420 }],
    ["can't be corrected", 8 * 86_400_000, {}],
  ])(
    "never stores a sender's own clock_error_minutes when the clock %s",
    (_name, clockSkewMs, noted) => {
      const received = Date.parse("2026-12-07T12:00:01.000Z");
      const isCorrected = "clock_error_minutes" in noted;
      const timestamp = received - 1000 + (isCorrected ? clockSkewMs : 0);
      const [chunk] = toSnapshotChunks(
        [
          snapshot(
            {
              $snapshot_data: [
                { type: 2, clock_error_minutes: 5, timestamp, delay: 1 },
                { delay: 2, timestamp, type: 3 },
              ],
            },
            { clockSkewMs },
          ),
        ],
        projects,
      );
      expect(lines(chunk?.body ?? "")).toEqual([
        ["w1", { type: 2, timestamp: received - 1000, delay: 1, ...noted }],
        ["w1", { delay: 2, timestamp: received - 1000, type: 3, ...noted }],
      ]);
      if (!isCorrected) {
        expect(chunk?.body).toContain(
          `["w1",{"delay":2,"timestamp":${timestamp},"type":3}]\n`,
        );
      }
    },
  );

  it("keeps the browser's times when the corrected ones are a week or more from receipt, as https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/nodejs/src/ingestion/pipelines/sessionreplay/parse-message-step.ts#L303-L319", () => {
    const data = [{ type: 2, timestamp: 1_765_000_000_000 }];
    const [chunk] = toSnapshotChunks(
      [
        snapshot(
          { $snapshot_data: data },
          {
            clockSkewMs:
              Date.UTC(9000, 0, 1) - Date.parse("2026-12-07T12:00:01.000Z"),
          },
        ),
      ],
      projects,
    );
    expect(chunk).toMatchObject({
      snapshots: [{ firstMs: 1_765_000_000_000 }],
    });
  });

  it.each([
    ["just under a week", 7 * 86_400_000 - 1, true],
    ["exactly a week", 7 * 86_400_000, false],
  ])(
    "corrects a recording whose corrected time is %s from receipt only if under a week",
    (_name, distance, corrected) => {
      const week = 7 * 86_400_000;
      const clockSkewMs = -week;
      const clientStart =
        Date.parse("2026-12-07T12:00:01.000Z") + distance - week;
      const [chunk] = toSnapshotChunks(
        [
          snapshot(
            { $snapshot_data: [{ type: 2, timestamp: clientStart }] },
            { clockSkewMs },
          ),
        ],
        projects,
      );
      expect(chunk?.snapshots[0]?.firstMs).toBe(
        corrected ? clientStart - clockSkewMs : clientStart,
      );
    },
  );

  it("does not correct event times twice when no rrweb event has a possible time", () => {
    const [chunk] = toSnapshotChunks(
      [
        snapshot(
          { $snapshot_data: [{ type: 2, timestamp: 3e14 }] },
          { clockSkewMs: 7 * 3_600_000 },
        ),
      ],
      projects,
    );
    expect(chunk?.snapshots[0]?.firstMs).toBe(
      Date.parse("2026-12-07T12:00:00.000Z"),
    );
  });

  it.each([
    ["no clock", undefined, 0],
    ["an accurate clock", 1000, 0],
    ["a clock two hours fast", 7_200_000, 7_200_000],
    [
      "a clock a minute short of seven days fast",
      7 * 86_400_000 - 60_000,
      7 * 86_400_000 - 60_000,
    ],
    ["a clock 40 days slow", -40 * 86_400_000, -40 * 86_400_000],
  ])(
    "times the session of a block recorded 40 days ago by when it arrived, from a browser with %s",
    (_name, clockSkewMs, browserError) => {
      const received = Date.parse("2026-12-07T12:00:01.000Z");
      const recorded = received - 40 * 86_400_000 + browserError;
      const [chunk] = toSnapshotChunks(
        [
          snapshot(
            { $snapshot_data: [{ timestamp: recorded }] },
            clockSkewMs === undefined ? {} : { clockSkewMs },
          ),
        ],
        projects,
      );
      expect(chunk).toMatchObject({
        snapshots: [
          {
            firstMs: recorded,
            sessionFirstMs: received,
            sessionLastMs: received,
          },
        ],
      });
    },
  );

  it.each([
    ["jumped 40 days fast", 40 * 86_400_000, 0],
    [
      "127 years slow",
      Date.UTC(1900, 0, 1) - Date.UTC(2026, 11, 7, 12, 0, 1),
      0,
    ],
    [
      "30 years slow",
      Date.UTC(1996, 11, 7, 12) - Date.UTC(2026, 11, 7, 12, 0, 1),
      0,
    ],
    ["accurate, for a block 30 days ahead", 0, 30 * 86_400_000],
  ])(
    "does not time a session by a correction its block refused, from a send clock %s",
    (_name, clockSkewMs, ahead) => {
      const received = Date.parse("2026-12-07T12:00:01.000Z");
      const recorded = received - 1000 + ahead;
      const [chunk] = toSnapshotChunks(
        [
          snapshot(
            {
              $snapshot_data: [
                { type: 2, timestamp: recorded },
                { type: 3, timestamp: recorded + 500 },
              ],
            },
            { clockSkewMs },
          ),
        ],
        projects,
      );
      expect(chunk).toMatchObject({
        snapshots: [
          {
            firstMs: recorded,
            sessionFirstMs: ahead === 0 ? recorded : received,
            sessionLastMs: ahead === 0 ? recorded + 500 : received,
          },
        ],
      });
    },
  );

  it("times the session of a block without possible rrweb times by arrival when its request clock is 40 days fast", () => {
    const received = Date.parse("2026-12-07T12:00:01.000Z");
    const [chunk] = toSnapshotChunks(
      [
        snapshot(
          { $snapshot_data: [{ type: 2, timestamp: 3e14 }] },
          {
            clockSkewMs: 40 * 86_400_000,
            timestamp: new Date(received - 40 * 86_400_000).toISOString(),
          },
        ),
      ],
      projects,
    );
    expect(chunk).toMatchObject({
      snapshots: [{ sessionFirstMs: received, sessionLastMs: received }],
    });
  });
});
