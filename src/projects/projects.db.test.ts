import { expect } from "@effect/vitest";
import { Cause, DateTime, Effect, Option, Result } from "effect";

import type { DatabaseFailure } from "../db/failure.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import {
  addProject,
  EVERY_PROJECT,
  newProject,
  projectDeletes,
} from "../server/testing/projects.ts";
import { NameTaken, Projects, TokenTaken } from "./projects.ts";
import type { ProjectChanges } from "./projects.ts";

const change = (fields: Partial<ProjectChanges>): ProjectChanges => ({
  token: null,
  name: null,
  anonymizeIps: null,
  retentionDays: null,
  replaced: {},
  merged: {},
  combined: {},
  touchesTeam: true,
  ...fields,
});

const tagged = (name: string, tags: unknown) =>
  addProject(`phc_${name}`, { name, settings: { tags } });

const starter = (name: string, column: number) => ({
  shortId: `short_${name}`,
  name,
  query: JSON.stringify({ kind: "SqlQuery", query: "select '1'" }),
  layouts: JSON.stringify({ sm: { x: column } }),
});

const refused = (
  attempt: Effect.Effect<unknown, DatabaseFailure | NameTaken | TokenTaken>,
) => Effect.map(Effect.flip(attempt), (error) => error instanceof TokenTaken);

onEachDatabase("Projects", (it) => {
  it.effect("creates a project and reads the same one back", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      const settings = { tags: ["a"], timezone: null, nested: { on: true } };
      const row = yield* projects.create(
        newProject("phc_a", { name: " Café ", anonymizeIps: true, settings }),
      );
      expect(row).toMatchObject({
        token: "phc_a",
        name: " Café ",
        anonymizeIps: true,
        replayRetentionDays: 30,
        settings,
        ingestedEvent: false,
        deletingAt: null,
      });
      expect(row.uuid).toMatch(
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
      );
      expect(yield* projects.get(row.id)).toEqual(Option.some(row));
      expect(yield* projects.get(row.id + 1)).toEqual(Option.none());
      expect(yield* projects.firstCreatedAt).toEqual(row.createdAt);
      const long = yield* addProject("phc_b", { retentionDays: 90 });
      expect(long.replayRetentionDays).toBe(90);
    }),
  );

  it.effect("gives a new project its dashboard, tiles in order", () =>
    Effect.gen(function* () {
      yield* addProject("phc_plain");
      const { id } = yield* addProject("phc_a", {
        starters: [starter("one", 0), starter("two", 6)],
      });
      expect(
        yield* portableSql(`
          select d.name as dashboard, i.name as insight,
            i.created_by_id as author, i.query ->> 'query' as query,
            t.layouts -> 'sm' ->> 'x' as x
          from dashboard_tiles t
          join dashboards d on d.id = t.dashboard_id
          join insights i on i.id = t.insight_id
          where d.project_id = ${id} and i.project_id = ${id}
            and t.project_id = ${id} and d.creation_mode = 'template'
          order by t.id
        `),
      ).toEqual([
        expect.objectContaining({ insight: "one", author: "alice" }),
        expect.objectContaining({
          dashboard: "Dashboard",
          insight: "two",
          query: "select '1'",
        }),
      ]);
    }),
  );

  it.effect("numbers default names around the ones taken", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a", { name: "default PROJECT " });
      yield* addProject("phc_b", { name: "Default project 3" });
      const names = yield* Effect.forEach(
        ["phc_c", "phc_d"],
        (token) => addProject(token, { name: null }),
        { concurrency: "unbounded" },
      );
      expect(names.map(({ name }) => name).toSorted()).toEqual([
        "Default project 2",
        "Default project 4",
      ]);
    }),
  );

  it.effect("gives one name to one project, however it's written", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      const names = ["ΚΟΣΜΟΣ", "κοσμος", " Κοσμοσ "];
      const made = yield* Effect.forEach(
        names,
        (name, at) => Effect.result(addProject(`phc_${at}`, { name })),
        { concurrency: "unbounded" },
      );
      expect(made.filter((each) => Result.isSuccess(each))).toHaveLength(1);
      const other = yield* addProject("phc_other", { name: "Café" });
      for (const name of names) {
        expect(yield* projects.nameTaken(name, null)).toBe(true);
        expect(
          yield* Effect.flip(projects.update(other.id, change({ name }))),
        ).toBeInstanceOf(NameTaken);
      }
      expect(yield* projects.nameTaken("CAFE\u0301", null)).toBe(true);
      for (const search of ["κοσ", "ΚΟΣΜΟΣ", "κοσμος"]) {
        expect(yield* projects.count({ ...EVERY_PROJECT, search })).toBe(1);
      }
    }),
  );

  it.effect("creates one first project when several callers want it", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      yield* Effect.forEach(
        ["phc_a", "phc_b", "phc_c"],
        (token) =>
          projects.createFirst(
            newProject(token, { name: null, starters: [starter(token, 0)] }),
          ),
        { concurrency: "unbounded" },
      );
      const [first, ...others] = yield* projects.page(EVERY_PROJECT);
      expect(others).toEqual([]);
      expect(first?.name).toBe("Default project");
      expect(yield* portableSql("select name from insights")).toEqual([
        { name: first?.token },
      ]);
    }),
  );

  it.effect("never creates another first project after a deleted one", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      const gone = yield* addProject("phc_gone");
      yield* projects.markDeleting(gone.id);
      yield* projects.createFirst(newProject("phc_a"));
      expect(yield* projects.count(EVERY_PROJECT)).toBe(0);
      yield* Effect.forEach(projectDeletes(gone.id), (statement) =>
        portableSql(statement),
      );
      yield* projects.createFirst(newProject("phc_b"));
      expect(yield* projects.count(EVERY_PROJECT)).toBe(0);
    }),
  );

  it.effect("changes only what it is given, merging nested settings", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      const before = yield* addProject("phc_a", {
        settings: {
          kept: 1,
          replaced: { old: 1 },
          merged: { same: 1, reset: 2 },
        },
      });
      yield* Effect.sleep("5 millis");
      const quiet = yield* projects.update(
        before.id,
        change({ name: "renamed", touchesTeam: false }),
      );
      expect(quiet).toEqual({ ...before, name: "renamed" });
      const after = yield* projects.update(
        before.id,
        change({
          anonymizeIps: true,
          retentionDays: 365,
          replaced: { replaced: { fresh: null } },
          merged: { merged: { reset: null, extra: 3 }, added: { first: 4 } },
        }),
      );
      expect(after).toMatchObject({
        name: "renamed",
        anonymizeIps: true,
        replayRetentionDays: 365,
      });
      expect(after.settings).toEqual({
        kept: 1,
        replaced: { fresh: null },
        merged: { same: 1, reset: null, extra: 3 },
        added: { first: 4 },
      });
      expect(DateTime.isGreaterThan(after.updatedAt, before.updatedAt)).toBe(
        true,
      );
      const nobody = yield* Effect.flip(projects.update(99, change({})));
      expect(Cause.isNoSuchElementError(nobody)).toBe(true);
    }),
  );

  it.effect("keeps every one of several changes made at once", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      const { id } = yield* addProject("phc_a");
      const names = ["a", "b", "c", "d", "e"];
      yield* Effect.forEach(
        names,
        (name) =>
          projects.update(id, change({ merged: { all: { [name]: true } } })),
        { concurrency: "unbounded" },
      );
      const row = Option.getOrThrow(yield* projects.get(id));
      expect(row.settings).toEqual({
        all: Object.fromEntries(names.map((name) => [name, true])),
      });
    }),
  );

  it.effect(
    "combines a setting with what is stored, also in saves at once",
    () =>
      Effect.gen(function* () {
        const projects = yield* Projects;
        const { id } = yield* addProject("phc_a", {
          settings: { kept: 1, names: "z" },
        });
        const names = ["a", "b", "c", "d", "e"];
        yield* Effect.forEach(
          names,
          (name) =>
            projects.update(
              id,
              change({
                combined: {
                  names: (stored) => `${String(stored)}${name}`,
                },
              }),
            ),
          { concurrency: "unbounded" },
        );
        const { settings } = Option.getOrThrow(yield* projects.get(id));
        expect(settings["kept"]).toBe(1);
        expect(String(settings["names"]).split("").toSorted()).toEqual([
          ...names,
          "z",
        ]);
      }),
  );

  it.effect("keeps a released token for the project that released it", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      const first = yield* addProject("phc_first");
      const second = yield* addProject("phc_second");
      const claim = (id: number, token: string) =>
        projects.update(id, change({ token }));
      expect(yield* refused(claim(second.id, "phc_first"))).toBe(true);
      expect((yield* claim(first.id, "phc_rotated")).token).toBe("phc_rotated");
      expect(yield* projects.tokenTaken("phc_first", second.id)).toBe(true);
      expect(yield* projects.tokenTaken("phc_first", null)).toBe(true);
      expect(yield* projects.tokenTaken("phc_first", first.id)).toBe(false);
      expect(yield* projects.tokenTaken("phc_rotated", first.id)).toBe(true);
      expect(yield* projects.tokenTaken("phc_unused", null)).toBe(false);
      expect(yield* refused(claim(second.id, "phc_first"))).toBe(true);
      expect((yield* claim(first.id, "phc_first")).token).toBe("phc_first");
      expect(yield* refused(claim(second.id, "phc_rotated"))).toBe(true);
      expect(Option.getOrThrow(yield* projects.get(second.id))).toEqual(second);
    }),
  );

  it.effect("filters by name and tags, and pages by ID", () =>
    Effect.gen(function* () {
      const projects = yield* Projects;
      yield* tagged("Checkout 100%", ["web", "prod"]);
      yield* tagged("checkout_api", ["prod"]);
      yield* tagged("Billing", ["web"]);
      yield* tagged("Untagged", null);
      const names = (
        page: Partial<typeof EVERY_PROJECT>,
        tags: string[] = [],
      ) =>
        Effect.map(projects.page({ ...EVERY_PROJECT, ...page, tags }), (rows) =>
          rows.map((row) => row.name),
        );
      expect(yield* names({ search: "CHECKOUT" })).toEqual([
        "Checkout 100%",
        "checkout_api",
      ]);
      expect(yield* names({ search: "0%" })).toEqual(["Checkout 100%"]);
      expect(yield* names({ search: "_" })).toEqual(["checkout_api"]);
      expect(yield* names({ search: "checkout".repeat(20) })).toEqual([]);
      expect(yield* names({}, ["prod", "web"])).toEqual(["Checkout 100%"]);
      expect(yield* names({ anyTag: true }, ["prod", "web"])).toEqual([
        "Checkout 100%",
        "checkout_api",
        "Billing",
      ]);
      expect(yield* names({ limit: 2, offset: 1 })).toEqual([
        "checkout_api",
        "Billing",
      ]);
      expect(
        yield* projects.count({ search: "", tags: ["web"], anyTag: false }),
      ).toBe(2);
      expect(yield* projects.nameTaken("BILLING", null)).toBe(true);
      expect(yield* projects.nameTaken("BILLING", 3)).toBe(false);
      expect(yield* projects.nameTaken("Bill", null)).toBe(false);
    }),
  );
});
