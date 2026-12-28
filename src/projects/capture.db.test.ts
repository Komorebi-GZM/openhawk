import { expect } from "@effect/vitest";
import { Effect, Option } from "effect";

import {
  call,
  onEachDatabase,
  portableSql,
} from "../server/testing/databases.ts";
import { hashedKey } from "../server/testing/keys.ts";
import { addProject, EVERY_PROJECT } from "../server/testing/projects.ts";
import { freshTokens } from "../server/testing/token-cache.ts";
import { listed, signedIn } from "../server/testing/users.ts";
import { Projects } from "./projects.ts";

onEachDatabase("Projects for capture", (it) => {
  it.effect("hides a project being deleted from everything that is live", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      const gone = yield* addProject("phc_gone");
      const kept = yield* addProject("phc_kept");
      const digest = yield* hashedKey("phc_gone");
      expect(yield* projects.byToken(digest)).toHaveLength(1);
      expect(yield* projects.firstLive([])).toMatchObject(
        Option.some({ id: gone.id }),
      );

      const marked = Option.getOrThrow(yield* projects.markDeleting(gone.id));
      expect(marked.deletingAt).not.toBeNull();
      expect(yield* projects.markDeleting(gone.id)).toEqual(Option.none());

      expect(yield* projects.get(gone.id)).toEqual(Option.some(marked));
      expect(yield* projects.live(gone.id)).toEqual(Option.none());
      expect(yield* projects.live(kept.id)).toEqual(
        Option.some({ id: kept.id, timezone: null }),
      );
      expect(yield* projects.firstLive([])).toEqual(
        Option.some({ id: kept.id, timezone: null }),
      );
      expect(yield* projects.firstLive([gone.id])).toEqual(Option.none());
      const dead = yield* projects.notLive([kept.id, gone.id, 99]);
      expect(new Set(dead)).toEqual(new Set([gone.id, 99]));
      expect(yield* projects.page(EVERY_PROJECT)).toEqual([kept]);
      expect(yield* projects.byToken(digest)).toEqual([]);
      expect(yield* projects.forRecording(digest, ["s"])).toEqual([]);
      expect(yield* projects.forCapture([digest], null)).toEqual([]);
      expect(yield* projects.nameTaken("phc_gone", null)).toBe(true);
    }),
  );

  it.effect("tells capture what a token may store", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      const settings = { session_recording_opt_in: false, other: "x" };
      const first = yield* addProject("phc_a", {
        anonymizeIps: true,
        settings,
      });
      const second = yield* addProject("phc_b");
      const sessions = Array.from(
        { length: 150 },
        (_item, index) => `s-${index}`,
      );
      yield* portableSql(`
        insert into replay_erasures (project_id, session_id)
        values (${first.id}, 's-149'), (${first.id}, 's-unasked'),
          (${second.id}, 's-1')
      `);
      const firstDigest = yield* hashedKey("phc_a");
      const secondDigest = yield* hashedKey("phc_b");
      const row = {
        id: first.id,
        digest: firstDigest,
        anonymizeIps: true,
      };
      expect(yield* projects.byToken(firstDigest)).toEqual([
        { ...row, settings },
      ]);
      expect(yield* projects.forRecording(firstDigest, sessions)).toEqual([
        { ...row, settings, erased: ["s-149"] },
      ]);
      expect(yield* projects.erasedSessions(first.id, sessions)).toEqual([
        "s-149",
      ]);
      const capture = (asked: Record<string, string[]> | null) =>
        Effect.map(
          projects.forCapture([firstDigest, secondDigest, "absent"], asked),
          (rows) => rows.toSorted((left, right) => left.id - right.id),
        );
      const captured = {
        ...row,
        recordingSet: true,
        recordingOptIn: false,
        erased: ["s-149"],
      };
      const other = {
        id: second.id,
        digest: secondDigest,
        anonymizeIps: false,
        recordingSet: false,
        recordingOptIn: null,
        erased: ["s-1"],
      };
      expect(
        yield* capture({ [firstDigest]: sessions, [secondDigest]: ["s-1"] }),
      ).toEqual([captured, other]);
      expect(yield* capture(null)).toEqual([
        { ...captured, erased: [] },
        { ...other, erased: [] },
      ]);
    }),
  );

  it.effect("knows once an event has arrived", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      const { id } = yield* addProject("phc_a", { retentionDays: 90 });
      expect(Option.getOrThrow(yield* projects.get(id)).ingestedEvent).toBe(
        false,
      );
      const at = "2026-12-07T12:00:00.000Z";
      yield* portableSql(`
        insert into project_arrivals (project_id, events_first_at)
        values (${id}, '${at}')
      `);
      const row = yield* projects.get(id);
      expect(Option.getOrThrow(row).ingestedEvent).toBe(true);
    }),
  );

  it.effect("stops taking a project's token once the API deletes it", () =>
    Effect.gen(function* () {
      const { id } = yield* addProject("phc_a");
      const as = {
        user: signedIn("alice"),
        members: [listed("alice")],
        tokens: freshTokens(),
      };
      const status = (path: string, method: "DELETE" | "GET" | "POST") =>
        Effect.map(
          call(
            path,
            method === "POST"
              ? {
                  method,
                  body: JSON.stringify({ token: "phc_a", distinct_id: "v" }),
                }
              : { method },
            as,
          ),
          (answer) => answer.status,
        );
      const flags = status("/flags/?v=2&config=true", "POST");
      expect(yield* flags).toBe(200);
      expect(yield* status(`/api/projects/${id}/`, "DELETE")).toBe(204);
      expect(yield* flags).toBe(401);
      const list = yield* call("/api/projects/", {}, as);
      expect(list.body).toMatchObject({ count: 0, results: [] });
    }),
  );
});
