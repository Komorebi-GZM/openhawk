import { expect, it } from "@effect/vitest";
import { runWithStartContext } from "@tanstack/start-storage-context";
import { Effect } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { vi } from "vitest";

import { dashboardListAtom } from "@/client/api/dashboards";
import { answeredBy } from "@/client/api/request";

import { getRouter } from "./router.tsx";

vi.mock("cloudflare:workers", () => ({ env: {} }));

const listOf = (name: string) => ({
  count: 1,
  next: null,
  previous: null,
  results: [
    {
      id: 3,
      name,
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
});

const rendered = (name: string) =>
  Effect.promise(async () =>
    runWithStartContext(
      {
        getRouter: async () => Promise.reject(new Error("no router")),
        request: new Request("https://openhawk.test/project/7"),
        startOptions: {},
        contextAfterGlobalMiddlewares: {
          api: answeredBy("https://openhawk.test", async () =>
            Response.json(listOf(name)),
          ),
          user: null,
        },
        handlerType: "router",
      },
      async () => {
        await Promise.resolve();
        const router = getRouter();
        await Effect.runPromise(
          AtomRegistry.getResult(
            router.options.context.atoms,
            dashboardListAtom(7),
          ),
        );
        return JSON.stringify(router.options.dehydrate?.());
      },
    ),
  );

it.effect("renders each of two requests at once with its own data", () =>
  Effect.gen(function* test() {
    const [ada, ben] = yield* Effect.all(
      [rendered("Ada's board"), rendered("Ben's board")],
      { concurrency: "unbounded" },
    );
    expect(ada).toContain("Ada's board");
    expect(ada).not.toContain("Ben's board");
    expect(ben).toContain("Ben's board");
    expect(ben).not.toContain("Ada's board");
  }),
);
