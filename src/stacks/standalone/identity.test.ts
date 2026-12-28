import { expect, it } from "@effect/vitest";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect, Option } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { vi } from "vitest";

import { AUDIENCE, signer } from "../../server/testing/access-signer.ts";
import { capturedLogs } from "../../server/testing/logs.ts";
import { basinEventQuery } from "../cloudflare/event-query.ts";
import { accessIdentity } from "./identity.ts";

vi.mock("../cloudflare/worker-env.ts", () => ({ toolResources: vi.fn() }));

// oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
const unset = {} as unknown as Env & ExecutionContext;

it.effect("logs the 500 it answers without Access settings", () =>
  Effect.gen(function* () {
    const logs = capturedLogs();
    const answer = yield* logs.capture(
      accessIdentity(() => basinEventQuery(Option.none())).serve(
        () => new Response("served"),
        new Request("https://openhawk.example.com/"),
        unset,
        unset,
      ),
    );
    expect(answer.status).toBe(500);
    expect(logs.lines).toEqual([
      expect.stringMatching(/"message":"server_error".*"status":500/u),
    ]);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("knows a person by an ID that isn't their address", () =>
  Effect.gen(function* () {
    const teamDomain = "https://ids.example.com";
    const { jwk, request } = yield* signer("ids");
    const identity = accessIdentity(() => basinEventQuery(Option.none()));
    const allowing = (emails: string) => ({
      ...unset,
      ACCESS_TEAM_DOMAIN: teamDomain,
      ACCESS_AUD: AUDIENCE,
      ACCESS_MCP_AUD: "c".repeat(64),
      ACCESS_ALLOWED_EMAILS: emails,
    });
    const both = allowing("owner@example.com, Ada@Example.com");
    const users: (EveryAppUser | null)[] = [];
    yield* identity
      .serve(
        (_request, _env, _ctx, user) => {
          users.push(user);
          return new Response("served");
        },
        yield* request(teamDomain, "ADA@example.com"),
        both,
        unset,
      )
      .pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((sent) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(sent, Response.json({ keys: [jwk] })),
            ),
          ),
        ),
      );
    const id = "774920a0-ed8f-5d9d-86c0-d4b0b6791807";
    expect(users).toMatchObject([
      {
        id,
        email: "ada@example.com",
        orgId: "b7f7e332-f54c-4bfa-9b48-857cfcfd76d4",
        orgName: "standalone",
        orgRole: "admin",
      },
    ]);
    const memberIn = (env: typeof both) =>
      identity.members(env, new Request(teamDomain), null).member(id);
    expect(yield* memberIn(both)).toMatchObject(
      Option.some({ email: "ada@example.com", role: "admin" }),
    );
    expect(yield* memberIn(allowing("owner@example.com"))).toEqual(
      Option.none(),
    );
  }),
);
