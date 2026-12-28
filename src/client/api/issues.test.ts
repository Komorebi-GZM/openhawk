import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { AtomRegistry } from "effect/reactivity";

import type { IssueEvent } from "./issues.ts";
import { sessionIdsOf, sessionsIn, watchableSessionsAtom } from "./issues.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

const recorded = {
  id: "0193a1b2-recorded",
  distinct_id: "user",
  viewed: false,
  viewers: [],
  recording_duration: 1,
  active_seconds: null,
  inactive_seconds: null,
  start_time: null,
  end_time: null,
  click_count: null,
  keypress_count: null,
  mouse_activity_count: null,
  console_log_count: null,
  console_warn_count: null,
  console_error_count: null,
  start_url: null,
  retention_period_days: null,
  expiry_time: null,
  recording_ttl: null,
  snapshot_source: null,
  snapshot_library: null,
  ongoing: false,
  activity_score: null,
  external_references: [],
  matches_filters: true,
  total_size: null,
  event_count: null,
};

const fakeRecordingsApi = () => {
  const asked: URL[] = [];
  const layer = fakeApi(ORIGIN, async (request) => {
    asked.push(new URL(request.url));
    return Response.json({
      results: [recorded],
      has_next: false,
      version: 4,
    });
  });
  return { asked, layer };
};

const watchable = (sessionIds: readonly string[]) =>
  Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
    AtomRegistry.getResult(
      registry,
      watchableSessionsAtom({ projectId: 7, sessionIds }),
      { suspendOnWaiting: true },
    ),
  );

const event = (session: unknown, uuid: string): IssueEvent => ({
  uuid,
  event: "$exception",
  distinct_id: "user",
  properties: session === undefined ? {} : { $session_id: session },
  timestamp: "2026-12-01T00:00:00.000Z",
  team_id: 7,
  elements_chain: "",
  created_at: "2026-12-01T00:00:00.000Z",
  person_mode: "full",
  person: null,
});

it("asks once for the sessions the events name, without repeats", () => {
  expect(
    sessionIdsOf(
      sessionsIn([
        event("0193a1b2-recorded", "1"),
        event(undefined, "2"),
        event("0193a1b2-recorded", "3"),
        event("0193a1b2-not-recorded", "4"),
        event(42, "5"),
        event("not a session id", "6"),
      ]),
    ),
  ).toEqual(["0193a1b2-recorded", "0193a1b2-not-recorded"]);
});

it.effect("offers Watch only for sessions the project has a recording of", () =>
  Effect.gen(function* test() {
    const { asked, layer } = fakeRecordingsApi();
    const sessions = ["0193a1b2-recorded", "0193a1b2-not-recorded"];
    const found = yield* watchable(sessions).pipe(Effect.provide(layer));
    expect([...found]).toEqual(["0193a1b2-recorded"]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.pathname).toBe("/api/projects/7/session_recordings");
    expect(asked[0]?.searchParams.get("session_ids")).toBe(
      JSON.stringify(sessions),
    );
    expect(asked[0]?.searchParams.get("limit")).toBe("2");
  }),
);

it.effect("asks nothing when no event names a session", () =>
  Effect.gen(function* test() {
    const { asked, layer } = fakeRecordingsApi();
    const found = yield* watchable([]).pipe(Effect.provide(layer));
    expect([...found]).toEqual([]);
    expect(asked).toHaveLength(0);
  }),
);
