import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { bucketReplayStore } from "@/server/storage/replay-store";
import { foldedApi } from "@/server/testing/captured";
import { onEachDatabase } from "@/server/testing/databases";
import { addKey } from "@/server/testing/keys";
import { memoryBucket } from "@/server/testing/memory-bucket";
import { addProject } from "@/server/testing/projects";

import { read } from "./atoms.ts";
import { activityAtom } from "./recording-activity.ts";
import { fakeApi, ORIGIN } from "./testing/fake-api.ts";

const TOKEN = "phc_a";
const KEY = "phx_activity";
const TAB = { $session_id: "s1", $window_id: "w1" };

onEachDatabase("a recording's activity", (it) => {
  it.effect("shows clicks when another event's $event_type is a number", () =>
    Effect.gen(function* test() {
      yield* addProject(TOKEN, {
        settings: { session_recording_opt_in: true },
      });
      yield* addKey(KEY);
      const api = yield* foldedApi(bucketReplayStore(memoryBucket()));
      const at = Date.now() - 60_000;
      const sent = (path: string, body: unknown) =>
        api.call(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const happened = (event: string, properties: object) =>
        Effect.andThen(
          sent("/batch/", {
            api_key: TOKEN,
            batch: [
              {
                event,
                distinct_id: "ann",
                timestamp: new Date(at).toISOString(),
                properties: { ...TAB, ...properties },
              },
            ],
          }),
          api.fold,
        );
      yield* sent("/s/", [
        {
          event: "$snapshot",
          properties: {
            token: TOKEN,
            distinct_id: "ann",
            ...TAB,
            $snapshot_data: [
              { type: 4, data: { href: "https://a.test/" }, timestamp: at },
              { type: 3, data: {}, timestamp: at + 1000 },
            ],
          },
        },
      ]);
      yield* happened("measured", {
        $event_type: 1,
        $current_url: 2,
        $exception_types: 3,
        $exception_values: true,
      });
      yield* happened("$autocapture", {
        $event_type: "click",
        $current_url: "https://a.test/",
      });
      yield* happened("$exception", {
        $exception_list: [{ type: "TypeError", value: "x is undefined" }],
      });
      const context =
        yield* Effect.context<Effect.Services<ReturnType<typeof api.call>>>();
      const server = fakeApi(ORIGIN, async (request) => {
        const { pathname, search } = new URL(request.url);
        const text = await request.text();
        const { status, body } = await Effect.runPromiseWith(context)(
          api.call(`${pathname}${search}`, {
            method: request.method === "POST" ? "POST" : "GET",
            headers: {
              authorization: `Bearer ${KEY}`,
              "content-type": "application/json",
            },
            ...(text === "" ? {} : { body: text }),
          }),
        );
        return Response.json(body, { status });
      });
      const { events } = yield* read(
        activityAtom({ projectId: 1, sessionId: "s1" }),
      ).pipe(Effect.provide(server));
      const shown = new Map(events.map((event) => [event.event, event]));
      expect(shown.get("$autocapture")).toMatchObject({
        action: "click",
        url: "https://a.test/",
      });
      expect(JSON.parse(shown.get("$exception")?.error_values ?? "")).toEqual([
        "x is undefined",
      ]);
      expect(shown.size).toBe(3);
    }),
  );
});
