import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { read } from "./atoms.ts";
import type { SessionEvent } from "./recording-activity.ts";
import {
  activityAtom,
  activityIssuesAtom,
  outsideTabs,
  placedIn,
  tabAt,
} from "./recording-activity.ts";
import { byWindow, parseBlock } from "./recordings.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

const START = Date.parse("2026-12-22T12:00:00.000Z");
const FAST_BY = 7 * 60_000;
const LENGTH = 20_000;

const frames = (windowId: string, start: number, error?: number) =>
  [
    [2, start],
    [3, start + LENGTH],
  ].map(([type, timestamp]) =>
    JSON.stringify([
      windowId,
      { type, timestamp, data: {}, clock_error_minutes: error },
    ]),
  );

const windows = byWindow(
  parseBlock(
    [
      ...frames("first", START + FAST_BY),
      ...frames("second", START + FAST_BY + 60_000),
    ].join("\n"),
  ),
);

const happened = (
  event: string,
  after: number,
  { tab = "first", delay = 0 } = {},
): SessionEvent => ({
  uuid: event,
  event,
  distinct_id: "visitor",
  timestamp: new Date(START + after + delay).toISOString(),
  window_id: tab,
  device_time: (START + FAST_BY + after) / 1000,
  url: null,
  action: null,
  text: null,
  element: "",
  error_types: null,
  error_values: null,
});

const fromServer = (event: string, after: number): SessionEvent => ({
  ...happened(event, after, { tab: "" }),
  device_time: null,
});

const placed = (tab: number, events: readonly SessionEvent[]) => {
  const window = windows[tab];
  return window === undefined
    ? []
    : placedIn(window, windows, { events, startedAt: START }).map(
        ({ event, at, seekTo }) => [event.event, at, seekTo],
      );
};

describe("a recording's activity", () => {
  it("puts events where they happened in the recording when the visitor's clock was wrong", () => {
    expect(
      placed(0, [
        happened("thrown", 9000),
        happened("clicked", 8990, { delay: 50 }),
        fromServer("charged", 12_000),
      ]),
    ).toEqual([
      ["clicked", 8990, 8990],
      ["thrown", 9000, 9000],
      ["charged", 12_000, 12_000],
    ]);
  });

  it("opens a server's event in the tab that was recording at that moment", () => {
    const events = [
      { ...fromServer("charged", 12_000), uuid: "charged" },
      { ...fromServer("shipped", 65_000), uuid: "shipped" },
    ];
    const tabOf = (uuid: string) =>
      tabAt(windows, { events, startedAt: START }, uuid);
    expect([tabOf("charged"), tabOf("shipped"), tabOf("unknown")]).toEqual([
      0, 1, 0,
    ]);
  });

  it.each([
    ["already at server time", START + FAST_BY - 5 * 60_000, 7],
    ["at the visitor's time, as is the recording's start", START + FAST_BY],
  ])(
    "puts events where they happened when the frames are %s",
    (_name, start, error?: number) => {
      const stored = byWindow(
        parseBlock(frames("first", start, error).join("\n")),
      );
      const [tab] = stored;
      expect(tab).toBeDefined();
      if (tab !== undefined) {
        const events = [
          happened("opened", -2000),
          happened("clicked", 9000),
          fromServer("charged", 12_000),
        ];
        expect(
          placedIn(tab, stored, { events, startedAt: start }).map(
            ({ event, at }) => [event.event, at],
          ),
        ).toEqual([
          ["opened", -2000],
          ["clicked", 9000],
          ["charged", 12_000],
        ]);
      }
    },
  );

  it("doesn't move events for one request that arrived minutes late", () => {
    const stored = byWindow(
      parseBlock(
        [
          ...frames("first", START, -3),
          ...frames("second", START),
          ...frames("second", START + 1000),
        ].join("\n"),
      ),
    );
    const [tab] = stored;
    expect(tab).toBeDefined();
    if (tab !== undefined) {
      const event = {
        ...happened("clicked", 9000),
        device_time: (START + 9000) / 1000,
      };
      expect(
        placedIn(tab, stored, { events: [event], startedAt: START }).map(
          ({ at }) => at,
        ),
      ).toEqual([9000]);
    }
  });

  it("follows the visitor's clock when it's set right during the recording", () => {
    const fast = 5 * 60_000;
    const stored = byWindow(
      parseBlock(
        [
          ...frames("first", START, 5),
          ...frames("first", START + LENGTH + 5000, 0),
        ].join("\n"),
      ),
    );
    const [tab] = stored;
    expect(tab).toBeDefined();
    if (tab !== undefined) {
      const clicked = (after: number, ahead: number) => ({
        ...happened("clicked", after),
        device_time: (START + after + ahead) / 1000,
      });
      const events = [
        clicked(5000, fast),
        fromServer("charged", 6000),
        clicked(30_000, 0),
        fromServer("refunded", 31_000),
      ];
      expect(
        placedIn(tab, stored, { events, startedAt: START }).map(({ at }) => at),
      ).toEqual([5000, 6000, 30_000, 31_000]);
    }
  });

  it("corrects a wrong clock from the recording's start when no event has the visitor's time", () => {
    expect(placed(0, [fromServer("charged", 12_000)])).toEqual([
      ["charged", 12_000, 12_000],
    ]);
  });

  it("jumps to the nearest end for events outside the recording", () => {
    expect(
      placed(0, [happened("opened", -4000), happened("left", 45_000)]),
    ).toEqual([
      ["opened", -4000, 0],
      ["left", 45_000, LENGTH],
    ]);
  });

  it("lists a tab's own events, timed from that tab's start", () => {
    const events = [
      happened("one", 1000),
      happened("two", 65_000, { tab: "second" }),
      happened("three", 66_000, { tab: "unrecorded" }),
    ];
    expect(placed(0, events)).toEqual([["one", 1000, 1000]]);
    expect(placed(1, events)).toEqual([["two", 5000, 5000]]);
    expect(outsideTabs(windows, events)).toBe(1);
  });
});

const START_ISO = new Date(START).toISOString();

const RECORDING = {
  id: "session",
  distinct_id: "visitor",
  viewed: false,
  viewers: [],
  recording_duration: 1,
  start_time: START_ISO,
  end_time: START_ISO,
  active_seconds: null,
  inactive_seconds: null,
  click_count: null,
  keypress_count: null,
  mouse_activity_count: null,
  console_log_count: null,
  console_warn_count: null,
  console_error_count: null,
  start_url: null,
  snapshot_source: null,
  snapshot_library: null,
  total_size: null,
  event_count: null,
  retention_period_days: null,
  expiry_time: null,
  recording_ttl: null,
  ongoing: false,
  activity_score: null,
  external_references: [],
  matches_filters: true,
};

const thrown = (id: number, visitor: string): SessionEvent => ({
  ...happened("$exception", 0),
  uuid: `event-${id}`,
  distinct_id: visitor,
});

const errorsOf = (visitor: string, next: string | null) => ({
  next,
  results: [
    {
      id: `event-of-${visitor}`,
      distinct_id: visitor,
      properties: { $exception_issue_id: `issue-of-${visitor}` },
      event: "$exception",
      timestamp: START_ISO,
      person: null,
      elements: [],
      elements_chain: "",
    },
  ],
});

const server = (
  pages: (page: number) => readonly SessionEvent[],
  errors: (visitor: string) => object = (visitor) => errorsOf(visitor, null),
) => {
  const asked = { events: 0, errors: 0, sql: "" };
  const layer = fakeApi(ORIGIN, async (request) => {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname.includes("/session_recordings/")) {
      return Response.json(RECORDING);
    }
    if (pathname.includes("/query")) {
      const rows = pages(asked.events);
      asked.events += 1;
      asked.sql = await request.text();
      const columns = Object.keys(happened("", 0));
      return Response.json({
        columns,
        types: columns.map((column) => [column, "String"]),
        results: rows.map((row) => Object.values(row)),
        hasMore: null,
        limit: null,
        offset: null,
        query: "",
      });
    }
    asked.errors += 1;
    return Response.json(errors(searchParams.get("distinct_id") ?? ""));
  });
  return { asked, layer };
};

const OPENED = { projectId: 1, sessionId: "session" };

describe("loading a recording's activity", () => {
  it.effect("links the errors of everyone in the recording", () => {
    const { layer } = server(() => [thrown(1, "ada"), thrown(2, "bob")]);
    return Effect.gen(function* test() {
      expect(yield* read(activityIssuesAtom(OPENED))).toEqual({
        issues: new Map([
          ["event-of-ada", "issue-of-ada"],
          ["event-of-bob", "issue-of-bob"],
        ]),
        cut: false,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks for the errors of only so many visitors, and says so", () => {
    const { asked, layer } = server(() =>
      Array.from({ length: 200 }, (_unused, id) => thrown(id, `visitor-${id}`)),
    );
    return Effect.gen(function* test() {
      const { issues, cut } = yield* read(activityIssuesAtom(OPENED));
      expect(asked.errors).toBe(10);
      expect(issues.size).toBe(asked.errors);
      expect(cut).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("stops following one visitor's errors, and says so", () => {
    const { asked, layer } = server(
      () => [thrown(1, "ada"), thrown(2, "bob")],
      (visitor) =>
        errorsOf(
          visitor,
          visitor === "ada" && asked.errors < 100
            ? `${ORIGIN}/api/projects/1/events/?before=${START_ISO}&offset=1`
            : null,
        ),
    );
    return Effect.gen(function* test() {
      const { issues, cut } = yield* read(activityIssuesAtom(OPENED));
      expect(asked.errors).toBe(10);
      expect(issues.get("event-of-bob")).toBe("issue-of-bob");
      expect(cut).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists the first 50,000 events, and says there are more", () => {
    const full = Array.from({ length: 10_000 }, (_unused, id) => ({
      ...happened("clicked", 0),
      uuid: String(id),
    }));
    const { asked, layer } = server((page) => (page < 20 ? full : []));
    return Effect.gen(function* test() {
      const { events, cut } = yield* read(activityAtom(OPENED));
      expect(events).toHaveLength(50_000);
      expect(asked.events).toBe(5);
      expect(cut).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks for a button's text as it was sent", () => {
    const { asked, layer } = server(() => [happened("clicked", 0)]);
    return Effect.gen(function* test() {
      yield* read(activityAtom(OPENED));
      expect(asked.sql).toContain("JSONExtractString(properties, '$el_text')");
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists every event of a shorter recording", () => {
    const { layer } = server(() => [happened("clicked", 0)]);
    return Effect.gen(function* test() {
      const { events, cut } = yield* read(activityAtom(OPENED));
      expect(events.map(({ event }) => event)).toEqual(["clicked"]);
      expect(cut).toBe(false);
    }).pipe(Effect.provide(layer));
  });
});
