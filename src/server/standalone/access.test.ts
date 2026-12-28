import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Option, Ref } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { AUDIENCE, signer } from "../testing/access-signer.ts";
import { logged } from "../testing/logs.ts";
import { accessEmail } from "./access.ts";

const MEMBER = "member@example.com";

const team = (teamDomain: string) =>
  Effect.gen(function* () {
    const before = yield* signer("before");
    const after = yield* signer("after");
    const published = yield* Ref.make([before.jwk]);
    const status = yield* Ref.make(200);
    const broken = yield* Ref.make<string | null>(null);
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        const keys = yield* Ref.get(published);
        return HttpClientResponse.fromWeb(
          request,
          new Response((yield* Ref.get(broken)) ?? JSON.stringify({ keys }), {
            status: yield* Ref.get(status),
          }),
        );
      }),
    );
    const signIn = (key: typeof before, sent: RequestInit = {}) =>
      Effect.flatMap(key.request(teamDomain, MEMBER), (request) =>
        accessEmail(
          new Request(request, {
            ...sent,
            headers: [...request.headers, ...new Headers(sent.headers)],
          }),
          {
            teamDomain,
            audience: AUDIENCE,
            mcpAudience: "c".repeat(64),
            emails: [MEMBER],
          },
          AUDIENCE,
        ),
      ).pipe(
        Effect.map(Option.isSome),
        Effect.provideService(HttpClient.HttpClient, client),
      );
    return { before, after, published, status, broken, signIn };
  });

layer(Layer.empty)("accessEmail", (it) => {
  it.effect("accepts a new signing key after Access starts using it", () =>
    Effect.gen(function* () {
      const access = yield* team("https://new-key.example.com");
      expect(yield* access.signIn(access.before)).toBe(true);
      yield* Ref.set(access.published, [access.before.jwk, access.after.jwk]);
      yield* TestClock.adjust("2 minutes");
      expect(yield* access.signIn(access.after)).toBe(true);
      expect(yield* access.signIn(access.before)).toBe(true);
    }),
  );

  it.effect("stops accepting a signing key that Access withdrew", () =>
    Effect.gen(function* () {
      const access = yield* team("https://withdrawn-key.example.com");
      expect(yield* access.signIn(access.before)).toBe(true);
      yield* Ref.set(access.published, [access.after.jwk]);
      yield* TestClock.adjust("2 hours");
      expect(yield* access.signIn(access.before)).toBe(false);
    }),
  );

  it.effect.each([
    ["POST", { origin: "https://elsewhere.example", cookie: "a=b" }, false],
    ["DELETE", { "sec-fetch-site": "cross-site", cookie: "a=b" }, false],
    ["GET", { "sec-fetch-site": "cross-site", cookie: "a=b" }, true],
    ["POST", { origin: "https://openhawk.example.com", cookie: "a=b" }, true],
    ["POST", { origin: "https://elsewhere.example" }, false],
    ["PATCH", { "sec-fetch-site": "cross-site" }, false],
    ["POST", { cookie: "a=b" }, true],
    ["POST", {}, true],
  ] as const)(
    "lets another site's page open a page, but not change anything: %s %o",
    ([method, headers, isSignedIn]) =>
      Effect.gen(function* () {
        const access = yield* team("https://other-site.example.com");
        yield* TestClock.adjust("2 hours");
        expect(yield* access.signIn(access.before, { method, headers })).toBe(
          isSignedIn,
        );
      }),
  );

  it.effect("refuses and logs why when Access's keys can't be fetched", () =>
    logged((lines) =>
      Effect.gen(function* () {
        const access = yield* team("https://no-keys.example.com");
        yield* Ref.set(access.status, 503);
        expect(yield* access.signIn(access.before)).toBe(false);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('"level":"ERROR"');
        expect(lines[0]).toContain("503");
        expect(lines[0]).not.toContain(MEMBER);
        expect(lines[0]).not.toContain("eyJ");
      }),
    ),
  );

  it.effect.each([
    ["https://not-json.example.com", MEMBER, "SyntaxError"],
    [
      "https://not-keys.example.com",
      JSON.stringify({ keys: [{ kid: "before", kty: MEMBER }] }),
      "SchemaError",
    ],
  ] as const)(
    "never logs the text of a broken keys answer from %s",
    ([teamDomain, answer, kind]) =>
      logged((lines) =>
        Effect.gen(function* () {
          const access = yield* team(teamDomain);
          yield* Ref.set(access.broken, answer);
          expect(yield* access.signIn(access.before)).toBe(false);
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain('"status":200');
          expect(lines[0]).toContain(kind);
          expect(lines[0]).not.toContain("member@");
        }),
      ),
  );

  it.effect("refuses a token Access didn't sign without logging", () =>
    logged((lines) =>
      Effect.gen(function* () {
        const access = yield* team("https://bad-token.example.com");
        expect(yield* access.signIn(access.after)).toBe(false);
        expect(lines).toEqual([]);
      }),
    ),
  );
});
