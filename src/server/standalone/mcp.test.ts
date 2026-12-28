import { describe, expect, it } from "@effect/vitest";
import { ToolError } from "@every-app/sdk/server";
import { testContext } from "@every-app/sdk/testing";
import { Effect, Schema } from "effect";

import { signedIn } from "../testing/users.ts";
import { toolInput } from "../tools/input.ts";
import type { AgentTool } from "../tools/run.ts";
import { serveMcp } from "./mcp.ts";

const failing = (error: Error) => {
  const tool = {
    title: "Fail",
    description: "Always fails.",
    risk: "read",
    input: toolInput(Schema.Struct({}), []),
    handler: () => Promise.reject(error),
  } satisfies AgentTool<unknown>;
  return Effect.promise(async () => {
    const answer = await serveMcp(
      { fail: tool },
      {
        request: new Request("https://hawk.example.com/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "fail", arguments: {} },
          }),
        }),
        // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
        env: {} as Env,
        ctx: testContext(),
        user: signedIn("ana"),
      },
    );
    return answer.text();
  });
};

describe("a failed tool call", () => {
  it.effect("shows the client the tool's own message", () =>
    Effect.gen(function* () {
      const answer = yield* failing(new ToolError("Project not found."));
      expect(answer).toContain("Project not found.");
      expect(answer).toContain('"isError":true');
    }),
  );

  it.effect("keeps an unexpected error's details from the client", () =>
    Effect.gen(function* () {
      const answer = yield* failing(new Error("password=hunter2"));
      expect(answer).not.toContain("hunter2");
      expect(answer).toContain('"isError":true');
    }),
  );
});
