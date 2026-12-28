import { beforeAll, describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { EventSink } from "../ingest/event-sink.ts";
import {
  adminLayer,
  adminQuery,
  SEED_TIMEOUT_MS,
} from "../testing/admin-database.ts";
import {
  answer,
  issueOf,
  NOT_FOUND,
  PERSON_1,
  refusal,
  seedTools,
  sinkLayer,
  snapshot,
  storedBlocks,
  sweepToolsReplays,
} from "../testing/tools.ts";

const decodeProject = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.Finite, name: Schema.String }),
);

beforeAll(() => seedTools, SEED_TIMEOUT_MS);

layer(Layer.merge(adminLayer, sinkLayer), { excludeTestServices: true })(
  "OpenHawk's MCP tools: access and writes",
  (it) => {
    describe("who can call them", () => {
      it.effect(
        "refuses a project it can't open exactly as one that doesn't exist",
        () =>
          Effect.gen(function* test() {
            const missing = yield* refusal("project_get", { id: 999 });
            expect(missing).toBe(NOT_FOUND);
            yield* adminQuery(
              "update projects set deleting_at = now() where id = 3",
            );
            const refused = yield* Effect.forEach(
              [
                ["project_get", { id: 3 }],
                ["persons_list", { project_id: 3 }],
                ["execute_sql", { project_id: 3, query: "select 1" }],
                [
                  "session_recording_delete",
                  { project_id: 3, id: "session-1" },
                ],
                ["persons_list", { project_id: 999 }],
              ] as const,
              ([name, args]) => refusal(name, args, "member"),
            );
            yield* adminQuery(
              "update projects set deleting_at = null where id = 3",
            );
            expect(refused).toEqual(refused.map(() => missing));
          }),
      );

      it.effect(
        "leaves project_id out only when there is exactly one project",
        () =>
          Effect.gen(function* test() {
            expect(yield* refusal("persons_list", {})).toContain(
              "pass project_id",
            );
            yield* adminQuery(
              "update projects set deleting_at = now() where id in (2, 3)",
            );
            const alone = yield* Effect.exit(
              answer("persons_list", { search: "p1@" }),
            );
            const deleted = yield* refusal("project_get", { id: 2 });
            yield* adminQuery(
              "update projects set deleting_at = null where id in (2, 3)",
            );
            expect(alone).toMatchObject({
              _tag: "Success",
              value: { results: [{ id: PERSON_1 }] },
            });
            expect(deleted).toBe(NOT_FOUND);
          }),
      );
    });

    describe("writing", () => {
      it.effect("updates an issue's status", () =>
        Effect.gen(function* test() {
          const issue = yield* issueOf(1);
          expect(
            yield* answer("error_tracking_issues_partial_update", {
              project_id: 1,
              id: issue,
              status: "resolved",
            }),
          ).toMatchObject({ id: issue, status: "resolved" });
          expect(
            yield* answer("error_tracking_issues_partial_update", {
              project_id: 1,
              id: issue,
              status: "active",
            }),
          ).toMatchObject({ status: "active", resolved_at: null });
        }),
      );

      it.effect("creates and updates a project", () =>
        Effect.gen(function* test() {
          const created = decodeProject(
            yield* answer("project_create", { name: "made by a tool" }),
          );
          expect(created).toMatchObject({ name: "made by a tool" });
          expect(
            yield* answer("project_settings_update", {
              id: created.id,
              name: "renamed",
              anonymize_ips: true,
            }),
          ).toMatchObject({ name: "renamed", anonymize_ips: true });
          expect(
            yield* refusal("project_create", { name: "no" }, "member"),
          ).toContain("admin");
        }),
      );

      it.effect(
        "deletes a recording with its stored blocks, then finds none",
        () =>
          Effect.gen(function* test() {
            yield* Effect.flatMap(EventSink, (sink) =>
              sink.write([snapshot("tool-doomed")], { replay: true }),
            );
            expect(storedBlocks("tool-doomed")).not.toEqual([]);
            expect(
              yield* answer("session_recording_delete", {
                project_id: 1,
                id: "tool-doomed",
              }),
            ).toEqual({});
            expect(storedBlocks("tool-doomed")).toEqual([]);
            expect(
              yield* answer("session_recording_delete", {
                project_id: 1,
                id: "tool-doomed",
              }),
            ).toEqual({});
          }),
      );

      it.effect("deletes persons by distinct ID", () =>
        Effect.gen(function* test() {
          expect(
            yield* answer("persons_bulk_delete", {
              project_id: 2,
              distinct_ids: ["user-2"],
            }),
          ).toMatchObject({ persons_found: 1, persons_deleted: 1 });
          expect(
            yield* answer("persons_list", { project_id: 2 }),
          ).toMatchObject({ results: [] });
          expect(yield* refusal("persons_bulk_delete", { project_id: 2 })).toBe(
            "You need to specify either distinct_ids or ids",
          );
        }),
      );

      it.effect("keeps a deleted person's recordings deleted", () =>
        Effect.gen(function* test() {
          const write = Effect.flatMap(EventSink, (sink) =>
            sink.write([snapshot("with-person")], { replay: true }),
          );
          yield* write;
          expect(
            yield* answer("persons_bulk_delete", {
              project_id: 1,
              distinct_ids: ["user-1"],
              delete_recordings: true,
            }),
          ).toMatchObject({ persons_deleted: 1 });
          yield* write;
          expect(
            yield* adminQuery(
              "select count(*)::int as visible from session_recordings where project_id=1 and session_id='with-person'",
            ),
          ).toEqual([{ visible: 0 }]);
          expect(
            yield* adminQuery(
              "select erased_at is null as pending from replay_erasures where project_id=1 and session_id='with-person'",
            ),
          ).toEqual([{ pending: true }]);
          yield* sweepToolsReplays;
          expect(storedBlocks("with-person")).toEqual([]);
          expect(
            yield* answer("session_recording_get", {
              project_id: 1,
              id: "with-person",
            }),
          ).toEqual({
            found: false,
            id: "with-person",
            reason: "recording_not_found",
            message:
              "No session recording is available for this ID in the active project.",
          });
        }),
      );
    });
  },
);
