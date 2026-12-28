import { PgClient } from "@effect/sql-pg";
import { expect } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Option } from "effect";

import type { IssueChanges } from "../server/api/issue-fields.ts";
import { lockActiveProject } from "../server/storage/erasure-fences.ts";
import { adminLayer } from "../server/testing/admin-database.ts";
import {
  onDatabases,
  onEachDatabase,
  portableSql,
  dialectSql,
} from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";
import { Issues } from "./issues.ts";

const DAY = 24 * 60 * 60 * 1000;
const MISSING = "00000000-0000-4000-8000-000000000000";

const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY).toISOString();

const EVER = daysAgo(10_000);

const seen = (
  fingerprint: string,
  days: number,
  status = "active",
  projectId = 1,
) =>
  portableSql(`
    insert into error_issues (project_id, fingerprint, status, first_seen,
      last_seen, occurrences)
    values (${projectId}, '${fingerprint}', '${status}', '${daysAgo(days + 1)}',
      '${daysAgo(days)}', 3)
  `);

const idOf = (fingerprint: string) =>
  Effect.gen(function* () {
    const issues = yield* Issues;
    const [key] = yield* issues.byFingerprint(1, [fingerprint]);
    return yield* Effect.fromNullishOr(key?.id);
  });

const changed = (id: string, changes: IssueChanges, projectId = 1) =>
  Effect.gen(function* () {
    const issues = yield* Issues;
    yield* issues.update({ projectId, id, changes });
    return Option.getOrThrow(yield* issues.get(1, id));
  });

onEachDatabase("Issues", (it) => {
  it.effect("pages a project's issues, last seen first, by status", () =>
    Effect.gen(function* () {
      const issues = yield* Issues;
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* seen("older", 3);
      yield* seen("newest", 1);
      yield* seen("solved", 2, "resolved");
      yield* seen("foreign", 2, "active", 2);
      const listed = (
        status: string | null,
        limit: number,
        offset: number,
        seenSince = EVER,
      ) =>
        Effect.map(
          issues.page({ projectId: 1, status, seenSince, limit, offset }),
          (rows) => rows.map(({ fingerprint }) => fingerprint),
        );
      expect(yield* listed(null, 10, 0)).toEqual(["newest", "solved", "older"]);
      expect(yield* listed(null, 1, 1)).toEqual(["solved"]);
      expect(yield* listed("active", 10, 0)).toEqual(["newest", "older"]);
      expect(yield* listed(null, 10, 0, daysAgo(2.5))).toEqual([
        "newest",
        "solved",
      ]);
      const counted = (
        projectId: number,
        status: string | null,
        seenSince = EVER,
      ) => issues.count({ projectId, status, seenSince });
      expect(yield* counted(1, null)).toBe(3);
      expect(yield* counted(1, "active")).toBe(2);
      expect(yield* counted(1, "active", daysAgo(2.5))).toBe(1);
      expect(yield* counted(2, null)).toBe(1);
      const [newest] = yield* issues.page({
        projectId: 1,
        status: null,
        seenSince: EVER,
        limit: 1,
        offset: 0,
      });
      expect(newest).toMatchObject({
        status: "active",
        severity: null,
        name: null,
        nameEdited: false,
        occurrences: "3",
        resolvedAt: null,
      });
    }),
  );

  it.effect("leaves out issues last seen before the project's retention", () =>
    Effect.gen(function* () {
      const issues = yield* Issues;
      yield* addProject("phc_a");
      yield* seen("kept", 1);
      yield* seen("old", 20);
      yield* seen("ancient", 3000);
      const listed = Effect.gen(function* () {
        const filter = { projectId: 1, status: null, seenSince: EVER };
        const page = yield* issues.page({ ...filter, limit: 10, offset: 0 });
        expect(yield* issues.count(filter)).toBe(page.length);
        return page.map(({ fingerprint }) => fingerprint);
      });
      expect(yield* listed).toEqual(["kept", "old"]);
      yield* portableSql(`
        insert into basin_retention (project_id, expired_before)
        values (1, '${daysAgo(10)}')
      `);
      expect(yield* listed).toEqual(["kept"]);
      expect(yield* issues.get(1, yield* idOf("old"))).toEqual(Option.none());
      expect(yield* issues.any(1)).toBe(true);
      expect(yield* issues.any(2)).toBe(false);
      yield* portableSql(
        `update basin_retention set expired_before = '${daysAgo(4000)}'`,
      );
      expect(yield* listed).toEqual(["kept", "old"]);
    }),
  );

  it.effect(
    "hides a generated title whose first event is past the retention",
    () =>
      Effect.gen(function* () {
        const issues = yield* Issues;
        yield* addProject("phc_a");
        yield* portableSql("update projects set event_retention_days = 30");
        yield* portableSql(`
          insert into error_issues (project_id, fingerprint, name, description,
            name_edited, description_edited, first_seen, last_seen)
          values
            (1, 'kept', 'Name', 'Text', false, false, '${daysAgo(20)}', '${daysAgo(1)}'),
            (1, 'expired', 'Name', 'Text', false, false, '${daysAgo(40)}', '${daysAgo(1)}'),
            (1, 'named', 'Typed', 'Text', true, false, '${daysAgo(40)}', '${daysAgo(1)}'),
            (1, 'described', 'Name', 'Typed', false, true, '${daysAgo(40)}', '${daysAgo(1)}')
        `);
        const fingerprints = ["described", "expired", "kept", "named"];
        const titles = Effect.gen(function* () {
          const page = yield* issues.page({
            projectId: 1,
            status: null,
            seenSince: EVER,
            limit: 10,
            offset: 0,
          });
          const matching = yield* issues.matching({
            projectId: 1,
            fingerprints,
            status: null,
            firstSeenAfter: null,
          });
          const got = yield* Effect.forEach(fingerprints, (fingerprint) =>
            Effect.gen(function* () {
              const row = yield* issues.get(1, yield* idOf(fingerprint));
              return Option.getOrThrow(row);
            }),
          );
          const shown = [page, matching, got].map((rows) =>
            Object.fromEntries(
              rows.map((row) => [row.fingerprint, [row.name, row.description]]),
            ),
          );
          expect(shown[1]).toEqual(shown[0]);
          expect(shown[2]).toEqual(shown[0]);
          return shown[0];
        });
        expect(yield* titles).toEqual({
          described: [null, "Typed"],
          expired: [null, null],
          kept: ["Name", "Text"],
          named: ["Typed", null],
        });
        yield* portableSql(
          `insert into basin_retention (project_id, expired_before) values (1, '${daysAgo(10)}')`,
        );
        expect(yield* titles).toMatchObject({ kept: [null, null] });
      }),
  );

  it.effect("changes only the fields it is given, and clears with null", () =>
    Effect.gen(function* () {
      const issues = yield* Issues;
      yield* addProject("phc_a");
      yield* seen("one", 1);
      const id = yield* idOf("one");
      yield* issues.update({
        projectId: 1,
        id,
        changes: { name: "Checkout", severity: "high" },
      });
      expect(Option.getOrThrow(yield* issues.get(1, id))).toMatchObject({
        name: "Checkout",
        nameEdited: true,
        description: null,
        descriptionEdited: false,
        severity: "high",
      });
      expect(yield* changed(id, { name: null, description: "" })).toMatchObject(
        {
          name: null,
          nameEdited: true,
          description: "",
          descriptionEdited: true,
          severity: "high",
        },
      );
      expect(yield* changed(id, { severity: null })).toMatchObject({
        severity: null,
        status: "active",
        resolvedUntil: null,
      });
    }),
  );

  it.effect("saves a text only with the current text version", () =>
    Effect.gen(function* () {
      const issues = yield* Issues;
      yield* addProject("phc_a");
      yield* seen("one", 1);
      const id = yield* idOf("one");
      const save = (changes: IssueChanges, textVersion?: number) =>
        Effect.gen(function* () {
          const isSaved = yield* issues.update({
            projectId: 1,
            id,
            changes,
            textVersion,
          });
          return [isSaved, Option.getOrThrow(yield* issues.get(1, id))];
        });
      expect(yield* save({ name: "first" }, 0)).toMatchObject([
        true,
        { name: "first", textVersion: 0 },
      ]);
      yield* portableSql(
        "insert into basin_identity_state (project_id, head, erasure_epoch) values (1, 1, 2)",
      );
      for (const version of [0, 1, 3]) {
        for (const text of [{ name: "old" }, { description: "old" }]) {
          expect(
            yield* save({ ...text, severity: "low" }, version),
          ).toMatchObject([
            false,
            { name: "first", description: null, severity: null },
          ]);
        }
      }
      expect(yield* save({ name: "new", description: "new" }, 2)).toMatchObject(
        [true, { name: "new", description: "new", textVersion: 2 }],
      );
      expect(
        yield* save({ name: null, description: "", severity: "high" }, 0),
      ).toMatchObject([
        true,
        { name: null, description: "", severity: "high" },
      ]);
      expect(yield* save({ name: "unversioned" })).toMatchObject([
        true,
        { name: "unversioned" },
      ]);
    }),
  );

  it.effect("keeps when and until what an issue is resolved", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* seen("one", 1);
      const id = yield* idOf("one");
      const resolved = yield* changed(id, { status: "resolved" });
      expect(resolved).toMatchObject({
        status: "resolved",
        resolvedUntil: "next_occurrence",
      });
      const { resolvedAt } = resolved;
      expect(resolvedAt).not.toBeNull();
      yield* Effect.sleep("5 millis");
      const until = yield* changed(id, {
        status: "resolved",
        resolved_until: "new_release",
      });
      expect(until).toMatchObject({ resolvedAt, resolvedUntil: "new_release" });
      expect(yield* changed(id, { name: "renamed" })).toMatchObject({
        resolvedAt,
        resolvedUntil: "new_release",
      });
      expect(yield* changed(id, { status: "resolved" })).toMatchObject({
        resolvedAt,
        resolvedUntil: "new_release",
      });
      expect(yield* changed(id, { status: "suppressed" })).toMatchObject({
        status: "suppressed",
        resolvedAt: null,
        resolvedUntil: null,
      });
    }),
  );

  it.effect("finds an issue by ID or fingerprint only in its project", () =>
    Effect.gen(function* () {
      const issues = yield* Issues;
      yield* addProject("phc_a");
      yield* addProject("phc_b");
      yield* seen("one", 1);
      const id = yield* idOf("one");
      const found = yield* issues.get(1, id.toUpperCase());
      expect(Option.map(found, (issue) => issue.id)).toEqual(Option.some(id));
      expect(yield* issues.get(1, MISSING)).toEqual(Option.none());
      expect(yield* issues.get(2, id)).toEqual(Option.none());
      expect(yield* changed(id, { status: "resolved" }, 2)).toMatchObject({
        status: "active",
      });
      const many = Array.from({ length: 300 }, (_item, index) => `f${index}`);
      expect(yield* issues.byFingerprint(1, [...many, "one"])).toEqual([
        { fingerprint: "one", id },
      ]);
      expect(yield* issues.byFingerprint(2, ["one"])).toEqual([]);
      expect(yield* issues.byFingerprint(1, [])).toEqual([]);
    }),
  );

  it.effect("says until when a distinct ID's profiles were erased", () =>
    Effect.gen(function* () {
      const issues = yield* Issues;
      const at = "2026-12-07T12:30:00.250Z";
      yield* addProject("phc_a");
      const columns =
        "project_id, distinct_id, profiles_through, profile_generation, retired_through, retired_keys";
      yield* dialectSql({
        postgres: `insert into basin_erasure (${columns}) values
          (1, 'erased', '${at}', 1, array['${at}'::timestamptz], array['key'])`,
        d1: `insert into basin_erasure (${columns}) values
          (1, 'erased', '${at}', 1, '["${at}"]', '["key"]')`,
      });
      yield* portableSql(`
        insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
        values (1, 'fenced', '${at}')
      `);
      const through = yield* issues.profilesErasedThrough(1, [
        "erased",
        "fenced",
        "nobody",
      ]);
      expect([...through.keys()]).toEqual(["erased"]);
      expect(Date.parse(through.get("erased") ?? "")).toBe(Date.parse(at));
      expect((yield* issues.profilesErasedThrough(2, ["erased"])).size).toBe(0);
      expect((yield* issues.profilesErasedThrough(1, [])).size).toBe(0);
    }),
  );
});

onDatabases(["postgres"])("Issues beside a deletion", (it) => {
  it.effect("doesn't save an old text once the deletion is through", () =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      const issues = yield* Issues;
      yield* addProject("phc_a");
      yield* seen("one", 1);
      const id = yield* idOf("one");
      const started = yield* Deferred.make<void>();
      const saving = yield* Effect.forkChild(
        Effect.andThen(
          Deferred.await(started),
          issues.update({
            projectId: 1,
            id,
            changes: { name: "old" },
            textVersion: 0,
          }),
        ),
      );
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* lockActiveProject(sql, 1);
          yield* sql`insert into basin_identity_state
            (project_id, head, erasure_epoch) values (1, 1, 1)`;
          yield* Deferred.done(started, Exit.void);
          yield* Effect.sleep("500 millis");
        }),
      );
      expect(yield* Fiber.join(saving)).toBe(false);
      expect(Option.getOrThrow(yield* issues.get(1, id)).name).toBeNull();
    }).pipe(Effect.provide(adminLayer)),
  );
});
