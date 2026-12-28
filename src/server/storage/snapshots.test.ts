import { describe, expect, it } from "@effect/vitest";

import type { IngestEvent } from "../ingest/envelope.ts";
import { toSnapshotChunks } from "./snapshots.ts";

const projects = new Map([
  ["phc_a", 1],
  ["phc_b", 2],
]);

const UUID_A = "0193F6D2-7C1E-7000-8000-00000000000A";
const UUID_B = "0193f6d2-7c1e-7000-8000-00000000000b";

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

const uuidOf = (...events: readonly IngestEvent[]) =>
  toSnapshotChunks(events, projects).at(0)?.uuid;

describe("toSnapshotChunks", () => {
  it("makes one chunk per project and session, sorted by rrweb time", () => {
    const chunks = toSnapshotChunks(
      [
        snapshot({ $snapshot_data: [{ type: 3, timestamp: 20 }] }),
        snapshot(
          { $window_id: "w2", $snapshot_data: { type: 2, timestamp: 10 } },
          { uuid: UUID_B },
        ),
        snapshot({ $snapshot_data: [{ timestamp: 5 }] }, { token: "phc_b" }),
        snapshot(
          { $session_id: "s2", $snapshot_data: [{ timestamp: 7 }] },
          { uuid: UUID_B },
        ),
      ],
      projects,
    );
    expect(
      chunks.map(({ projectId, sessionId, startMs, endMs, uuid }) => ({
        projectId,
        sessionId,
        startMs,
        endMs,
        uuid,
      })),
    ).toEqual([
      {
        projectId: 1,
        sessionId: "s1",
        startMs: 10,
        endMs: 20,
        uuid: "b3c589a4-28ce-b13f-9d4f-f7993c2b8998",
      },
      {
        projectId: 2,
        sessionId: "s1",
        startMs: 5,
        endMs: 5,
        uuid: UUID_A.toLowerCase(),
      },
      { projectId: 1, sessionId: "s2", startMs: 7, endMs: 7, uuid: UUID_B },
    ]);
    expect(lines(chunks[0]?.body ?? "")).toEqual([
      ["w2", { type: 2, timestamp: 10 }],
      ["w1", { type: 3, timestamp: 20 }],
    ]);
  });

  it("names a block by all its events, so a retry that carries more is kept", () => {
    const first = snapshot({ $snapshot_data: [{ timestamp: 1 }] });
    const second = { ...first, uuid: UUID_B };
    const third = { ...first, uuid: "0193f6d2-7c1e-7000-8000-00000000000c" };
    expect(uuidOf(first)).toBe(UUID_A.toLowerCase());
    expect(uuidOf(first, second)).toBe(uuidOf(first, second));
    expect(uuidOf(first, second)).not.toBe(uuidOf(first));
    expect(uuidOf(first, second)).not.toBe(uuidOf(first, second, third));
  });

  it("uses the session id for a missing window id", () => {
    const chunk = toSnapshotChunks(
      [snapshot({ $window_id: undefined, $snapshot_data: [{ timestamp: 1 }] })],
      projects,
    ).at(0);
    expect(lines(chunk?.body ?? "")).toEqual([["s1", { timestamp: 1 }]]);
  });

  it("keys the same payload the same way whatever the server time", () => {
    const event = snapshot({ $snapshot_data: [{ timestamp: 1 }] });
    const later = { ...event, timestamp: "2026-12-07T13:00:00.000Z" };
    expect(toSnapshotChunks([later], projects)).toEqual(
      toSnapshotChunks([event], projects),
    );
  });

  it("times a request holding 200k rrweb events", () => {
    const events = Array.from({ length: 200_000 }, (_unused, index) => ({
      timestamp: 1000 + index,
    }));
    const chunk = toSnapshotChunks(
      [snapshot({ $snapshot_data: events })],
      projects,
    ).at(0);
    expect(chunk?.startMs).toBe(1000);
    expect(chunk?.endMs).toBe(200_999);
  });

  it("leaves out frames without a time, and makes nothing of only such frames", () => {
    const chunks = toSnapshotChunks(
      [
        snapshot({
          $snapshot_data: [
            { seq: 2 },
            { seq: 1, timestamp: 9 },
            { seq: 3, timestamp: 0 },
            { seq: 4, timestamp: "9" },
            { seq: 5, timestamp: 9e15 },
          ],
        }),
        snapshot({ $session_id: "s2", $snapshot_data: [{ seq: 2 }] }),
      ],
      projects,
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ startMs: 9, endMs: 9 });
    expect(lines(chunks[0]?.body ?? "")).toEqual([
      ["w1", { seq: 1, timestamp: 9 }],
    ]);
  });

  it("skips other events, unknown tokens, no data and unsafe session ids", () => {
    expect(
      toSnapshotChunks(
        [
          snapshot({ $snapshot_data: [{ timestamp: 1 }] }, { event: "x" }),
          snapshot({ $snapshot_data: [{ timestamp: 1 }] }, { token: "phc_z" }),
          snapshot({}),
          snapshot({ $snapshot_data: [] }),
          snapshot({ $snapshot_data: "nope" }),
          snapshot({ $session_id: "../x", $snapshot_data: [{ timestamp: 1 }] }),
        ],
        projects,
      ),
    ).toEqual([]);
  });

  it("summarizes each chunk, and times it by rrweb, not by the event", () => {
    const chunk = toSnapshotChunks(
      [
        snapshot({
          $snapshot_source: "web",
          $lib: "web",
          $snapshot_data: [
            { type: 4, timestamp: 1000, data: { href: "https://app.test/a" } },
            { type: 3, timestamp: 1200, data: { source: 2, type: 2 } },
            { type: 3, timestamp: 1300, data: { source: 5 } },
            { type: 3, timestamp: 0, data: { source: 5 } },
          ],
        }),
        snapshot(
          { $snapshot_data: [{ type: 3, timestamp: 1100 }] },
          { uuid: UUID_B },
        ),
      ],
      projects,
    ).at(0);
    expect(chunk).toMatchObject({
      distinctId: "user-1",
      snapshotSource: "web",
      snapshotLibrary: "web",
      startMs: 1000,
      endMs: 1300,
      firstUrl: "https://app.test/a",
      snapshots: [
        {
          uuid: UUID_A.toLowerCase(),
          firstMs: 1000,
          clickCount: 1,
          keypressCount: 1,
          mouseActivityCount: 1,
          eventCount: 3,
          activeMilliseconds: 100,
        },
        {
          uuid: UUID_B,
          firstMs: 1100,
          clickCount: 0,
          eventCount: 1,
          activeMilliseconds: 0,
        },
      ],
    });
    expect(chunk?.size).toBe(new TextEncoder().encode(chunk?.body).length);
  });

  it("falls back on the events' times when no rrweb event has a possible one", () => {
    const chunk = toSnapshotChunks(
      [snapshot({ $snapshot_data: [{ type: 2, timestamp: 3e14 }] })],
      projects,
    ).at(0);
    expect(chunk?.snapshots[0]?.firstMs).toBe(
      Date.parse("2026-12-07T12:00:00.000Z"),
    );
    expect(chunk?.snapshotLibrary).toBe("web");
  });
});
