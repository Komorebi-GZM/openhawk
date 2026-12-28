import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  ask,
  decodeInsight,
  panel,
  seedDashboards,
} from "../server/testing/dashboard-routes.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";
import { addProject } from "../server/testing/projects.ts";
import { signedIn } from "../server/testing/users.ts";

const decodeNames = Schema.decodeUnknownSync(
  Schema.Struct({
    count: Schema.Finite,
    results: Schema.Array(
      Schema.Struct({ name: Schema.NullOr(Schema.String) }),
    ),
  }),
);

const namesOf = (query: string) =>
  Effect.map(ask(`insights/?${query}`), ({ body }) =>
    decodeNames(body).results.map(({ name }) => name),
  );

const save = (body: object, user = signedIn("alice", "member")) =>
  Effect.map(
    ask("insights/", {
      method: "POST",
      user,
      body: { query: panel("select 1 as n"), ...body },
    }),
    (created) => decodeInsight(created.body),
  );

onEachDatabase("The list of insights", (it) => {
  it.effect("keeps an insight's tags and whether it's a favorite", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const { id } = yield* save({
        name: "Alpha",
        tags: [" Sales ", "sales", "", "East"],
        favorited: true,
      });
      const path = `insights/${id}/`;
      const read = Effect.map(ask(path), ({ body }) => body);
      expect(yield* read).toMatchObject({
        tags: ["east", "sales"],
        favorited: true,
      });
      yield* ask(path, { method: "PATCH", body: { name: "Beta" } });
      expect(yield* read).toMatchObject({
        name: "Beta",
        tags: ["east", "sales"],
        favorited: true,
      });
      yield* ask(path, {
        method: "PATCH",
        body: { tags: ["north"], favorited: false },
      });
      expect(yield* read).toMatchObject({ tags: ["north"], favorited: false });
      expect(yield* namesOf("search=north")).toEqual(["Beta"]);
      yield* ask(path, { method: "PATCH", body: { tags: [] } });
      expect(yield* read).toMatchObject({ tags: [] });
    }),
  );

  it.effect("isn't exported as CSV, and says so", () =>
    Effect.gen(function* test() {
      yield* addProject("phc_one");
      expect(yield* ask("insights/?format=csv")).toMatchObject({
        status: 400,
        body: { attr: "format" },
      });
      expect((yield* ask("insights/?format=json")).status).toBe(200);
    }),
  );

  it.effect("sorts and filters before it's paged", () =>
    Effect.gen(function* test() {
      yield* addProject("phc_one");
      yield* save({ name: "Zulu", tags: ["sales"], favorited: true });
      yield* save({ name: "alpha", tags: ["north", "sales"] });
      yield* save(
        { name: "Beta", description: "zulu" },
        signedIn("bob", "member"),
      );
      yield* portableSql(
        "update insights set created_at = '2026-01-01T00:00:00.000Z', last_modified_at = '2026-03-01T00:00:00.000Z' where name = 'Zulu'",
      );
      yield* portableSql(
        "update insights set created_at = '2026-02-01T00:00:00.000Z', last_modified_at = '2026-02-01T00:00:00.000Z' where name = 'alpha'",
      );
      for (const [query, names] of [
        ["order=name", ["Beta", "Zulu", "alpha"]],
        ["order=-name&limit=1", ["alpha"]],
        ["order=created_at", ["Zulu", "alpha", "Beta"]],
        ["order=-last_modified_at", ["Beta", "Zulu", "alpha"]],
        ["order=last_modified_at&limit=1&offset=1", ["Zulu"]],
        ["search=zulu", ["Zulu", "Beta"]],
        ["search=zulu&order=name", ["Beta", "Zulu"]],
        ["date_to=2001-01-01", []],
        ["date_from=2026-02-15&date_to=2026-03-15", ["Zulu"]],
        ["created_date_from=2026-01-15&created_date_to=2026-02-15", ["alpha"]],
        ['tags=["Sales"]', ["Zulu", "alpha"]],
        ['tags=["never"]', []],
        ["favorited=true", ["Zulu"]],
        ["favorited=true&search=zulu", ["Zulu"]],
        ['created_by=["alice"]&order=name', ["Zulu", "alpha"]],
        ['created_by=["olive"]', []],
        ["user=true&order=name", ["Zulu", "alpha"]],
        ['user=true&created_by=["bob"]', []],
        ["saved=true&order=name", ["Beta", "Zulu", "alpha"]],
        ["saved=false", []],
      ] as const) {
        expect([query, yield* namesOf(query)]).toEqual([query, names]);
      }
      for (const query of [
        "order=result",
        "tags=sales",
        "created_by=[1]",
        "insight=FUNNELS",
      ]) {
        expect([query, (yield* ask(`insights/?${query}`)).status]).toEqual([
          query,
          400,
        ]);
      }
    }),
  );
});
