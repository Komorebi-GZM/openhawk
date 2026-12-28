import { describe, expect, it } from "@effect/vitest";

import { byWindow, parseBlock } from "@/client/api/recordings";
import { toSnapshotChunks } from "@/server/storage/snapshots";

const lines = (timestamp: number, error?: number) =>
  [2, 3].map((type, index) =>
    JSON.stringify([
      "w1",
      {
        type,
        timestamp: timestamp + index,
        data: {},
        clock_error_minutes: error,
      },
    ]),
  );

describe("a recording from a wrong clock", () => {
  it.each([
    ["fast", 150_000, 5 * 60_000],
    ["slow", -150_000, 0],
    ["seven hours and a half step fast", 25_350_000, 25_500_000],
  ])(
    "keeps the order of frames from a clock %s whose requests round differently",
    (_name, clockSkewMs, corrected) => {
      const received = Date.parse("2026-12-07T12:00:00.000Z");
      const request = (after: number, late: number, types: number[]) =>
        toSnapshotChunks(
          [
            {
              token: "phc_a",
              uuid: "0193f6d2-7c1e-7000-8000-00000000000a",
              event: "$snapshot",
              distinctId: "visitor",
              properties: {
                $session_id: "s1",
                $window_id: "w1",
                $snapshot_data: types.map((type, index) => ({
                  type,
                  data: {},
                  timestamp: received + clockSkewMs + after + index,
                })),
              },
              timestamp: new Date(received).toISOString(),
              receivedAt: new Date(received + after + late).toISOString(),
              clockSkewMs: clockSkewMs - late,
            },
          ],
          new Map([["phc_a", 1]]),
        ).map(({ body }) => body);
      const files = [
        ...request(0, 0, [4, 2]),
        ...request(1000, 800, [3, 3]),
        ...request(2000, 0, [3, 3]),
      ];
      const stored = new Set(
        files.map((file) => parseBlock(file)[0]?.event.timestamp),
      );
      expect(Math.max(...[...stored].map(Number))).toBeGreaterThan(
        Math.min(...[...stored].map(Number)) + 290_000,
      );
      expect(byWindow(files.flatMap((file) => parseBlock(file)))).toMatchObject(
        [
          {
            events: [
              [4, 0],
              [2, 1],
              [3, 1000],
              [3, 1001],
              [3, 2000],
              [3, 2001],
            ].map(([type, after = 0]) => ({
              type,
              timestamp: received + clockSkewMs - corrected + after,
            })),
          },
        ],
      );
    },
  );

  it("keeps frames apart when the visitor's clock was set right in between", () => {
    const [tab] = byWindow(
      parseBlock(
        [...lines(1000, 420), ...lines(5000), ...lines(9000, 5)].join("\n"),
      ),
    );
    expect(tab?.events.map(({ timestamp }) => timestamp)).toEqual([
      1000, 1001, 5000, 5001, 9000, 9001,
    ]);
  });

  it("plays a request once that was sent again and rounded differently", () => {
    const [tab] = byWindow(
      parseBlock([...lines(600_000, 3), ...lines(900_000, 2)].join("\n")),
    );
    expect(tab?.events.map(({ timestamp }) => timestamp)).toEqual([
      600_000, 600_001,
    ]);
  });

  it("reads a stored file, whose lines can never change", () => {
    const [tab] = byWindow(
      parseBlock(`["w1",{"type":2,"data":{},"timestamp":1796644500000,"clock_error_minutes":3}]
["w1",{"type":3,"data":{},"timestamp":1796644801000,"clock_error_minutes":2}]
["w1",{"type":3,"data":{},"timestamp":1796644502000,"clock_error_minutes":3}]
`),
    );
    expect(tab).toEqual({
      id: "w1",
      correctedBy: 300_000,
      clocks: [
        { error: 2, correctedBy: 300_000 },
        { error: 3, correctedBy: 300_000 },
      ],
      events: [
        { type: 2, data: {}, timestamp: 1_796_644_500_000 },
        { type: 3, data: {}, timestamp: 1_796_644_501_000 },
        { type: 3, data: {}, timestamp: 1_796_644_502_000 },
      ],
    });
  });
});
