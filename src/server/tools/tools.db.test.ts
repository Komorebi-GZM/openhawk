import { beforeAll, describe, expect, layer, vi } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer, SEED_TIMEOUT_MS } from "../testing/admin-database.ts";
import {
  addToolEvents,
  answer,
  answerText,
  issueOf,
  PERSON_1,
  refusal,
  seedTools,
  sinkLayer,
  unavailableToolSql,
} from "../testing/tools.ts";

const decodeIds = Schema.decodeUnknownSync(
  Schema.Struct({
    count: Schema.Finite,
    results: Schema.Array(Schema.Struct({ id: Schema.String })),
  }),
);

const rows = (query: string) =>
  Effect.map(
    answerText("execute_sql", { project_id: 1, query }),
    (text) => text.split("\n").length - 1,
  );

beforeAll(() => seedTools, SEED_TIMEOUT_MS);

layer(Layer.merge(adminLayer, sinkLayer), { excludeTestServices: true })(
  "OpenHawk's MCP tools",
  (it) => {
    describe("reading", () => {
      it.effect("lists and gets projects", () =>
        Effect.gen(function* test() {
          expect(yield* answer("projects_get", {})).toMatchObject([
            { id: 1, name: "one" },
            { id: 2 },
            { id: 3 },
          ]);
          expect(yield* answer("project_get", { id: 2 })).toMatchObject({
            id: 2,
            name: "two",
            api_token: "phc_two",
          });
        }),
      );

      it.effect("lists and gets persons", () =>
        Effect.gen(function* test() {
          expect(
            yield* answer("persons_list", { project_id: 1, search: "p1@" }),
          ).toMatchObject({
            next: null,
            results: [{ id: PERSON_1, distinct_ids: ["user-1"] }],
          });
          expect(
            yield* answer("persons_retrieve", { project_id: 1, id: PERSON_1 }),
          ).toMatchObject({ uuid: PERSON_1, name: "p1@example.com" });
          expect(
            yield* refusal("persons_retrieve", { project_id: 2, id: PERSON_1 }),
          ).toBe("Not found.");
        }),
      );

      it.effect("lists group types and groups, and finds a group", () =>
        Effect.gen(function* test() {
          expect(
            yield* answer("groups_types_list", { project_id: 1 }),
          ).toMatchObject({
            results: [{ group_type: "type-p1", group_type_index: 0 }],
          });
          expect(
            yield* answer("groups_list", {
              project_id: 1,
              group_type_index: 0,
            }),
          ).toMatchObject({ results: [{ group_key: "group-p1" }] });
          expect(
            yield* answer("groups_find", {
              project_id: 1,
              group_type_index: 0,
              group_key: "group-p1",
            }),
          ).toMatchObject({ group_key: "group-p1", notebook: null });
        }),
      );

      it.effect("lists and gets error issues, their events and releases", () =>
        Effect.gen(function* test() {
          const issue = yield* issueOf(1);
          expect(
            yield* answer("query_error_tracking_issues_list", {
              project_id: 1,
            }),
          ).toMatchObject({ results: [{ id: issue, name: "issue-p1" }] });
          expect(
            yield* answer("query_error_tracking_issue", {
              project_id: 1,
              issueId: issue,
            }),
          ).toMatchObject({ id: issue, status: "active" });
          expect(
            yield* answer("query_error_tracking_issue_events", {
              project_id: 1,
              issueId: issue,
            }),
          ).toMatchObject({
            results: [{ distinct_id: "user-1" }],
          });
          const releases = yield* answer("error_tracking_releases_list", {
            project_id: 1,
            version: "1.0.0",
          });
          expect(releases).toMatchObject({
            count: 1,
            results: [
              { hash_id: "hash-1", metadata: { git: { branch: "main" } } },
            ],
          });
          expect(JSON.stringify(releases)).not.toContain("remote_url");
          const release = yield* answer("error_tracking_releases_retrieve", {
            project_id: 1,
            id: decodeIds(releases).results[0]?.id,
          });
          expect(release).toMatchObject({
            version: "1.0.0",
            metadata: { git: { branch: "main" } },
          });
          expect(JSON.stringify(release)).not.toContain("remote_url");
          expect(
            yield* answer("error_tracking_releases_list", {
              project_id: 1,
              project: "nope",
            }),
          ).toMatchObject({ count: 0, results: [] });
          expect(
            yield* answer("error_tracking_releases_list", {
              project_id: 1,
              project: "web",
            }),
          ).toMatchObject({ count: 1 });
        }),
      );

      it.effect("lists recordings and gets one's metadata", () =>
        Effect.gen(function* test() {
          expect(
            yield* answer("query_session_recordings_list", { project_id: 1 }),
          ).toMatchObject({
            results: [{ id: "session-1", distinct_id: "user-1" }],
            has_next: false,
          });
          expect(
            yield* answer("query_session_recordings_list", {
              project_id: 1,
              person_uuid: "00000000-0000-4000-8000-0000000000ff",
            }),
          ).toMatchObject({ results: [] });
          const single = yield* answer("session_recording_get", {
            project_id: 1,
            id: "session-1",
          });
          expect(single).toMatchObject({
            id: "session-1",
            snapshot_library: "p1",
            person: { uuid: PERSON_1 },
          });
          expect(single).not.toHaveProperty("person.properties");
        }),
      );
    });

    describe("execute_sql", () => {
      it.effect("sees only the asked project's rows", () =>
        Effect.gen(function* test() {
          const query =
            "select event, distinct_id from events where timestamp > now() - interval 30 day order by event";
          expect(
            yield* answerText("execute_sql", { project_id: 1, query }),
          ).toBe('["event","distinct_id"]\n["$exception","user-1"]');
          expect(
            yield* answerText("execute_sql", { project_id: 2, query }),
          ).toBe('["event","distinct_id"]\n["event-p2","user-2"]');
          expect(
            yield* refusal("execute_sql", {
              project_id: 1,
              query: "select count() from events where project_id = 2",
            }),
          ).toContain("project_id is reserved");
          expect(
            yield* refusal("execute_sql", {
              project_id: 1,
              query: "select count() from persons",
            }),
          ).toContain("persons table isn't available");
        }),
      );

      it.effect("returns 100 rows unless asked, and never more than 500", () =>
        Effect.gen(function* test() {
          const restore = addToolEvents(600);
          try {
            expect(yield* rows("select uuid from events")).toBe(100);
            expect(yield* rows("select uuid from events limit 2;")).toBe(2);
            expect(yield* rows("select uuid from events limit 5000")).toBe(500);
          } finally {
            restore();
          }
        }),
      );

      it.effect("shortens long values unless told not to", () =>
        Effect.gen(function* test() {
          const query = `select '${"x".repeat(600)}' as long`;
          expect(
            yield* answerText("execute_sql", { project_id: 1, query }),
          ).toContain(
            `["long"]\n["${"x".repeat(400)}" (first 400 of 600 characters)]\n`,
          );
          expect(
            yield* answerText("execute_sql", {
              project_id: 1,
              query,
              truncate: false,
            }),
          ).toBe(`["long"]\n["${"x".repeat(600)}"]`);
        }),
      );

      it.effect(
        "applies filters only through {filters}, and names ignored inputs",
        () =>
          Effect.gen(function* test() {
            const filters = { dateRange: { date_from: "-7d" } };
            expect(
              yield* answerText("execute_sql", {
                project_id: 1,
                query: "select event from events where {filters}",
                filters,
              }),
            ).toBe('["event"]\n["$exception"]');
            expect(
              yield* refusal("execute_sql", {
                project_id: 1,
                query: "select '{filters}' from events",
                filters,
              }),
            ).toContain("no {filters} placeholder");
            for (const none of [{}, { dateRange: {} }, null]) {
              expect(
                yield* answerText("execute_sql", {
                  project_id: 1,
                  query: "select event from events",
                  filters: none,
                }),
              ).toBe('["event"]\n["$exception"]');
            }
            const broken = { project_id: 1, query: "select event from from" };
            expect(yield* refusal("execute_sql", { ...broken, filters })).toBe(
              yield* refusal("execute_sql", broken),
            );
            expect(
              yield* answerText("execute_sql", {
                project_id: 1,
                query: "select 1 as one",
                rows: 5,
              }),
            ).toBe(
              '["one"]\n[1]\n\nIgnored input keys: "rows". These keys are not part of the tool\'s input schema, so the tool did not use them.',
            );
          }),
      );

      it.effect("says the query failed when SQL isn't configured", () =>
        Effect.gen(function* test() {
          const written = vi.spyOn(console, "error").mockReturnValue();
          expect(yield* unavailableToolSql).toEqual({
            failed: true,
            text: "Basin query failed",
          });
          const lines = written.mock.calls.flat().map(String);
          written.mockRestore();
          expect(lines).toEqual([
            expect.stringMatching(/"message":"server_error".*"route":"tool"/u),
          ]);
          expect(
            yield* answerText("execute_sql", {
              project_id: 1,
              query: "select 1 as one",
            }),
          ).toBe('["one"]\n[1]');
        }),
      );
    });
  },
);
