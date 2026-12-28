import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { bucketReplayStore } from "../storage/replay-store.ts";
import { capturedErrors } from "../testing/captured-errors.ts";
import { foldedApi } from "../testing/captured.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { addKey } from "../testing/keys.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { addProject } from "../testing/projects.ts";

const KEY = "phx_issue_titles";
const TOKEN = "phc_a";

onEachDatabase("An error sent with a title for its issue", (it) => {
  it.effect("names the issue, also when its name is read from the event", () =>
    Effect.gen(function* () {
      yield* addProject(TOKEN);
      yield* addKey(KEY);
      const { call, fold } = yield* foldedApi(
        bucketReplayStore(memoryBucket()),
      );
      yield* call("/batch/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: TOKEN,
          batch: [
            {
              event: "$exception",
              distinct_id: "ann",
              properties: {
                $exception_list: [{ type: "TypeError", value: "boom" }],
                $issue_name: "Checkout failed",
                $issue_description: "The card was refused",
              },
            },
          ],
        }),
      });
      yield* fold;
      const issues = Effect.map(
        call("/api/projects/1/error_tracking/issues/", {
          headers: { authorization: `Bearer ${KEY}` },
        }),
        ({ body }) => body,
      );
      const titled = {
        results: [
          { name: "Checkout failed", description: "The card was refused" },
        ],
      };
      expect(yield* issues).toMatchObject(titled);
      yield* portableSql(
        "update error_issues set name = null, description = null",
      );
      expect(yield* issues).toMatchObject(titled);
    }),
  );

  it.effect("keeps its title after a deletion, also on a large error", () =>
    Effect.gen(function* () {
      const { ask, capture, search, send, detail } = yield* capturedErrors();
      const padding = "x".repeat(270_000);
      const $exception_list = [{ type: "TypeError", value: "boom" }];
      yield* capture(
        { $exception_list, padding, $issue_name: "Card declined" },
        { $exception_list, padding, $exception_fingerprint: "untitled" },
      );
      yield* send({
        person: "bob",
        properties: { $exception_list, $exception_fingerprint: "other" },
      });
      yield* ask("persons/bulk_delete/", {
        distinct_ids: ["bob"],
        delete_events: true,
      });
      const issues = yield* search();
      expect(new Set(issues.map(({ name }) => name))).toEqual(
        new Set(["Card declined", "TypeError"]),
      );
      for (const { id, name } of issues) {
        expect(yield* detail(id)).toMatchObject({ name, description: "boom" });
      }
    }),
  );

  it.effect("can take the error's own type or message as its new title", () =>
    Effect.gen(function* () {
      const { ask, capture, search } = yield* capturedErrors();
      yield* capture({
        $exception_list: [{ type: "TypeError", value: "boom" }],
        $issue_name: "Checkout failed",
        $issue_description: "The card was refused",
      });
      yield* portableSql(
        "update error_issues set name = null, description = null",
      );
      const [issue] = yield* search();
      const path = `error_tracking/issues/${issue?.id}/`;
      const sent = { name: "Checkout failed", description: "boom" };
      expect((yield* ask(path, sent, "PATCH")).body).toMatchObject(sent);
      const typed = { name: "TypeError", description: "boom" };
      expect((yield* ask(path, typed, "PATCH")).body).toMatchObject(typed);
      expect(yield* search()).toMatchObject([typed]);
    }),
  );
});
