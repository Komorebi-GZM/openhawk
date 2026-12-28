import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { AtomRegistry, Hydration } from "effect/reactivity";

import { dashboardListAtom } from "./dashboards.ts";
import { ORIGIN, fakeApi } from "./testing/fake-api.ts";

const listed = {
  count: 1,
  next: null,
  previous: null,
  results: [
    {
      id: 3,
      name: "Main",
      description: "",
      pinned: false,
      created_at: "2026-12-01T00:00:00.000Z",
      created_by: null,
      last_accessed_at: null,
      is_shared: false,
      deleted: false,
      creation_mode: "template",
      tags: [],
      restriction_level: 21,
      effective_restriction_level: 21,
      effective_privilege_level: 37,
      user_access_level: "editor",
      last_refresh: null,
      team_id: 7,
    },
  ],
};

const serving = () => {
  const asked: string[] = [];
  const layer = fakeApi(ORIGIN, async (request) => {
    asked.push(new URL(request.url).pathname);
    return Response.json(listed);
  });
  return { asked, layer };
};

it.effect(
  "shows dashboards loaded on the server with no request in the browser",
  () =>
    Effect.gen(function* test() {
      const server = serving();
      const state = yield* Effect.gen(function* render() {
        const registry = yield* AtomRegistry.AtomRegistry;
        yield* AtomRegistry.getResult(registry, dashboardListAtom(7));
        return Hydration.dehydrate(registry);
      }).pipe(Effect.provide(server.layer));
      expect(server.asked).toEqual(["/api/projects/7/dashboards"]);
      const browser = serving();
      const shown = yield* Effect.gen(function* hydrate() {
        const registry = yield* AtomRegistry.AtomRegistry;
        Hydration.hydrate(registry, structuredClone(state));
        return yield* AtomRegistry.getResult(registry, dashboardListAtom(7));
      }).pipe(Effect.provide(browser.layer));
      expect(shown.results.map((each) => each.name)).toEqual(["Main"]);
      expect(browser.asked).toEqual([]);
    }),
);
