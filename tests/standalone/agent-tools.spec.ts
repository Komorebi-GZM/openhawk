import { listTools, testRequest } from "@every-app/sdk/testing";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { Effect, Schema } from "effect";
import { expect, test } from "effect-playwright/test";

import { OPENHAWK_URL } from "../endpoints.ts";
import { capture, E2EProject, e2eProject, poll, rawRows } from "../openhawk.ts";
import {
  ACCESS_AUD,
  ACCESS_MCP_AUD,
  ADMIN,
  EVERYAPP_MODE_URL,
  OWNER,
} from "./endpoints.ts";
import { refusedTokens, signed } from "./signed.ts";

const MCP_URL = `${OPENHAWK_URL}/mcp`;

const forAgents = (email: string) =>
  signed(email, { claims: { aud: [ACCESS_MCP_AUD] } });

const connected = Effect.fn("connected")(function* connected(email: string) {
  const token = yield* forAgents(email);
  return yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(MCP_URL), {
          requestInit: { headers: { "cf-access-jwt-assertion": token } },
        }),
      );
      return client;
    }),
    (client) => Effect.promise(() => client.close()),
  );
});

const call = (client: Client, name: string, args: Record<string, unknown>) =>
  Effect.promise(async () => {
    const { content, isError } = await client.callTool({
      name,
      arguments: args,
    });
    const text = content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
    return { text, failed: isError === true };
  });

const everyApp = {
  fetch: (request: Request) => {
    const { pathname } = new URL(request.url);
    return fetch(new Request(`${EVERYAPP_MODE_URL}${pathname}`, request));
  },
};

const listRequest = (headers: Readonly<Record<string, string>>) => ({
  method: "POST",
  headers: {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...headers,
  },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});

const post = (url: string, headers: Readonly<Record<string, string>> = {}) =>
  Effect.promise(async () => {
    const response = await fetch(url, listRequest(headers));
    return { status: response.status, text: await response.text() };
  });

const Insight = Schema.fromJsonString(
  Schema.Struct({ id: Schema.Int, name: Schema.String }),
);

const CHART = {
  kind: "InsightVizNode",
  source: {
    kind: "TrendsQuery",
    series: [{ kind: "EventsNode", event: "agent_signup" }],
  },
};

test.describe(() => {
  test.layer(e2eProject("e2e-agent-tools"))((it) => {
    it.effect("offers an AI client the tools an EveryApp install offers", () =>
      Effect.gen(function* () {
        const client = yield* connected(OWNER);
        const { tools } = yield* Effect.promise(() => client.listTools());
        const { tools: expected } = yield* Effect.promise(() =>
          listTools(everyApp, { env: { EVERYAPP_APP_ID: "openhawk" } }),
        );
        expect(
          tools.map(({ name, title, description, inputSchema }) => ({
            name,
            title,
            description,
            inputSchema,
          })),
        ).toEqual(
          expect.arrayContaining(
            expected.map(({ name, title, description, inputSchema }) => ({
              name,
              title,
              description,
              inputSchema: expect.objectContaining(inputSchema),
            })),
          ),
        );
        expect(tools).toHaveLength(expected.length);
        const hints = (name: string) =>
          tools.find((tool) => tool.name === name)?.annotations;
        expect(hints("persons_bulk_delete")).toMatchObject({
          readOnlyHint: false,
          destructiveHint: true,
        });
        expect(hints("execute_sql")).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
        });
      }),
    );

    it.effect("runs a query and creates a chart as an allowed member", () =>
      Effect.gen(function* () {
        const project = yield* E2EProject;
        yield* capture("agent_signup", "agent-user", new Date().toISOString());
        yield* poll(rawRows(project.id), (rows) => {
          expect(rows.length).toBeGreaterThanOrEqual(1);
        });
        const client = yield* connected(ADMIN);
        const answer = yield* call(client, "execute_sql", {
          project_id: project.id,
          query:
            "select event, count() as total from events where timestamp > now() - interval 1 day group by event",
        });
        expect(answer.failed, answer.text).toBe(false);
        expect(answer.text).toContain("agent_signup");

        const made = yield* call(client, "insight_create", {
          project_id: project.id,
          name: "Agent signups",
          query: CHART,
        });
        expect(made.failed, made.text).toBe(false);
        const { id } = yield* Schema.decodeEffect(Insight)(made.text);
        const kept = yield* call(client, "insight_get", {
          project_id: project.id,
          id,
        });
        expect(yield* Schema.decodeEffect(Insight)(kept.text)).toEqual({
          id,
          name: "Agent signups",
        });
      }),
    );

    it.effect("tells the client what is wrong with a call", () =>
      Effect.gen(function* () {
        const client = yield* connected(OWNER);
        const missing = yield* call(client, "project_get", {
          id: 2_000_000_000,
        });
        expect(missing).toEqual({ failed: true, text: "Project not found." });
        const invalid = yield* call(client, "project_get", { id: "seven" });
        expect(invalid.failed).toBe(true);
        expect(invalid.text).toContain("id");
      }),
    );

    it.effect("refuses every token Access didn't sign for the tools", () =>
      Effect.gen(function* () {
        for (const token of [
          ...(yield* refusedTokens(ACCESS_MCP_AUD)),
          yield* signed(OWNER, { claims: { aud: [ACCESS_AUD] } }),
        ]) {
          for (const headers of [
            { "cf-access-jwt-assertion": token },
            { cookie: `CF_Authorization=${token}` },
            { authorization: `Bearer ${token}` },
          ]) {
            const { status, text } = yield* post(MCP_URL, headers);
            expect(status).toBe(401);
            expect(text).not.toContain("execute_sql");
          }
        }
        expect((yield* post(MCP_URL)).status).toBe(401);
      }),
    );

    it.effect("answers a signed token, but not from another website", () =>
      Effect.gen(function* () {
        const headers = {
          "cf-access-jwt-assertion": yield* forAgents(OWNER),
        };
        const answered = yield* post(MCP_URL, headers);
        expect(answered.status).toBe(200);
        expect(answered.text).toContain("execute_sql");
        const foreign = yield* post(MCP_URL, {
          ...headers,
          origin: "https://elsewhere.example",
        });
        expect(foreign.status).toBe(401);
        expect(foreign.text).not.toContain("execute_sql");
      }),
    );

    it.effect("doesn't let a token for the tools open the app or its API", () =>
      Effect.gen(function* () {
        const token = yield* forAgents(OWNER);
        for (const path of ["/", "/mcp/", "/mcp/settings", "/api/users/@me/"]) {
          const { status } = yield* Effect.promise(() =>
            fetch(`${OPENHAWK_URL}${path}`, {
              headers: { "cf-access-jwt-assertion": token },
            }),
          );
          expect(status, path).toBe(401);
        }
      }),
    );

    it.effect("adds no /mcp to an EveryApp install", () =>
      Effect.gen(function* () {
        const token = yield* forAgents(OWNER);
        const answers = yield* Effect.forEach(
          ["/mcp", "/no-such-page"],
          (path) =>
            Effect.promise(async () => {
              const response = await fetch(
                await testRequest(`${EVERYAPP_MODE_URL}${path}`, {
                  ...listRequest({
                    accept: "application/json, text/event-stream, text/html",
                    "cf-access-jwt-assertion": token,
                  }),
                  appId: "openhawk",
                }),
              );
              return {
                status: response.status,
                type: response.headers.get("content-type"),
              };
            }),
        );
        expect(answers).toEqual([
          { status: 404, type: "text/html; charset=utf-8" },
          { status: 404, type: "text/html; charset=utf-8" },
        ]);
      }),
    );
  });
});
