import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  ask,
  panel,
  seedDashboards,
} from "../server/testing/dashboard-routes.ts";
import { call, onEachDatabase } from "../server/testing/databases.ts";
import { listed, signedIn } from "../server/testing/users.ts";

const User = Schema.Struct({ uuid: Schema.String });
const decodeUser = Schema.decodeUnknownSync(User);
const decodeListed = Schema.decodeUnknownSync(
  Schema.Struct({
    count: Schema.Finite,
    results: Schema.Array(
      Schema.Struct({
        name: Schema.NullOr(Schema.String),
        created_by: Schema.NullOr(User),
      }),
    ),
  }),
);

const alice = signedIn("0193f6d2-7c1e-7000-8000-000000000001", "member");
const bob = signedIn("0193f6d2-7c1e-7000-8000-000000000002", "member");

const make = (path: string, body: object, user = alice) =>
  ask(path, { method: "POST", user, body });

const found = (query: string) =>
  Effect.map(ask(`dashboards/?${query}`), ({ body }) => {
    const { count, results } = decodeListed(body);
    return [count, ...results.map(({ name }) => name)];
  });

onEachDatabase("The list of dashboards", (it) => {
  it.effect(
    "names each author with the UUID that the author's own user has",
    () =>
      Effect.gen(function* test() {
        yield* seedDashboards;
        yield* make("dashboards/", { name: "Alice's" });
        yield* make("dashboards/", { name: "Bob's" }, bob);
        const query = panel("select 1 as n");
        yield* make("insights/", { name: "Alice's", query });
        yield* make("insights/", { name: "Bob's", query }, bob);
        const me = yield* call(
          "/api/users/@me/",
          { method: "GET" },
          { user: alice, members: [listed(alice.id, "member")] },
        );
        const { uuid } = decodeUser(me.body);
        for (const path of ["dashboards/", "insights/"]) {
          const { results } = decodeListed((yield* ask(path)).body);
          expect(
            results.filter((row) => row.created_by?.uuid === uuid),
          ).toMatchObject([{ name: "Alice's" }]);
        }
      }),
  );

  it.effect("has only the dashboards asked for, before it's paged", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      yield* make("dashboards/", { name: "Zebra", pinned: true });
      yield* make("dashboards/", { name: "Yak", description: "zebra" }, bob);
      yield* make("dashboards/", { name: "Generated Dashboard: a flag" }, bob);
      expect(yield* found("search=zebra")).toEqual([2, "Zebra", "Yak"]);
      expect(yield* found("search=zebra&limit=1&offset=1")).toEqual([2, "Yak"]);
      expect(yield* found("search=zebar")).toEqual([2, "Zebra", "Yak"]);
      expect(yield* found("search=giraffe")).toEqual([0]);
      expect(yield* found("pinned=true")).toEqual([1, "Zebra"]);
      expect(yield* found("creation_mode=template")).toEqual([1, "Dashboard"]);
      expect(yield* found("creation_mode=unlisted")).toEqual([0]);
      expect(yield* found(`created_by=${alice.id}`)).toEqual([1, "Zebra"]);
      expect(yield* found("created_by=oops")).toEqual([0]);
      expect(yield* found('tags=["sales"]')).toEqual([0]);
      expect(yield* found("exclude_generated=true&limit=1")).toEqual([
        3,
        "Zebra",
      ]);
      expect(yield* found("search=")).toHaveLength(5);
    }),
  );
});
