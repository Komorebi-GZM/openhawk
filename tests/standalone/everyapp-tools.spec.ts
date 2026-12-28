import { callTool } from "@every-app/sdk/testing";
import { Effect, Layer } from "effect";
import { expect, test } from "effect-playwright/test";

import { capture, E2EProject, e2eProject, poll, rawRows } from "../openhawk.ts";
import { EVERYAPP_MODE_URL } from "./endpoints.ts";

const openhawk = {
  fetch: (request: Request) => {
    const { pathname } = new URL(request.url);
    return fetch(new Request(`${EVERYAPP_MODE_URL}${pathname}`, request));
  },
};

const seeded = Layer.effectDiscard(
  Effect.gen(function* seed() {
    const project = yield* E2EProject;
    yield* capture("mcp_signup", "mcp-user", new Date().toISOString());
    yield* poll(rawRows(project.id), (batch) => {
      expect(batch.length).toBeGreaterThanOrEqual(1);
    });
  }),
);

test.describe(() => {
  test.layer(Layer.provideMerge(seeded, e2eProject("e2e-mcp-tools")))((it) => {
    it.effect("answers an AI client's SQL in EveryApp mode", () =>
      Effect.gen(function* run() {
        const project = yield* E2EProject;
        const answer = yield* Effect.promise(() =>
          callTool(
            openhawk,
            "execute_sql",
            {
              project_id: project.id,
              query:
                "select event, count() as total from events where timestamp > now() - interval 1 day group by event",
            },
            { env: { EVERYAPP_APP_ID: "openhawk" } },
          ),
        );
        const text = JSON.stringify(answer);
        expect(text).toContain("mcp_signup");
        expect(text).not.toContain("isError");
      }),
    );
  });
});
