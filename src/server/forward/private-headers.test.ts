import { describe, expect, it } from "@effect/vitest";
import { Effect, Ref } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { forwardOrServe } from "./proxy.ts";

const forward = (path: string, headers: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const sent = yield* Ref.make<Readonly<Record<string, string>>>({});
    const url = yield* Ref.make("");
    const client = HttpClient.make((request) =>
      Ref.set(sent, request.headers).pipe(
        Effect.andThen(Ref.set(url, request.url)),
        Effect.as(
          HttpClientResponse.fromWeb(
            request,
            new Response("from PostHog", {
              status: 201,
              headers: [
                ["x-from", "posthog"],
                ["set-cookie", "first=1; Path=/"],
                ["set-cookie", "second=2"],
                ["clear-site-data", '"cookies"'],
                ["content-security-policy", "img-src 'none'"],
              ],
            }),
          ),
        ),
      ),
    );
    const background: Promise<unknown>[] = [];
    const response = yield* forwardOrServe(
      new Request(`https://openhawk.test${path}`, {
        method: "POST",
        body: "{}",
        headers,
      }),
      { FORWARD_TO: "https://us.i.example.com" },
      {
        waitUntil: (work) => {
          background.push(work);
        },
      },
      () => Promise.resolve(new Response(null, { status: 200 })),
      {
        lagBytes: 1024,
        waitForPrimary: "1 second",
        afterPrimary: "1 second",
      },
    ).pipe(Effect.provideService(HttpClient.HttpClient, client));
    yield* Effect.promise(() => Promise.all(background));
    return { sent: yield* Ref.get(sent), url: yield* Ref.get(url), response };
  });

const KEPT = {
  "content-type": "application/json",
  "user-agent": "posthog-js",
  origin: "https://shop.test",
  "x-forwarded-for": "203.0.113.7",
};

describe.each([
  { request: "an event", path: "/i/v1/analytics/events" },
  { request: "a flags request", path: "/flags/?v=2" },
])("$request sent on to PostHog", ({ path }) => {
  it.effect("leaves out what identifies a member", () =>
    Effect.gen(function* test() {
      const { sent } = yield* forward(path, {
        ...KEPT,
        Cookie: "session=member; CF_Authorization=signed.access.jwt",
        "Cf-Access-Jwt-Assertion": "signed.access.jwt",
        "Cf-Access-Authenticated-User-Email": "member@example.com",
        "Cf-Access-Client-Id": "service.access",
        "Cf-Access-Client-Secret": "service-secret",
        "X-EveryApp-Identity": "signed.identity.jwt",
      });
      expect(sent).toEqual(KEPT);
    }),
  );

  it.effect.each([
    "Bearer phc_project",
    "Bearer phs_flags",
    "bearer phc_project",
    "BEARER   phc_project",
  ])("keeps the PostHog key in %s", (authorization) =>
    Effect.gen(function* test() {
      const { sent } = yield* forward(path, { ...KEPT, authorization });
      expect(sent).toEqual({ ...KEPT, authorization });
    }),
  );

  it.effect.each([
    "Bearer signed.member.jwt",
    "Bearer epat_member",
    "Bearer phx_personal",
    "bearer  phx_personal",
    "bearer  epat_member",
    "Bearer phc_project phx_personal",
    "Basic bWVtYmVyOnBhc3N3b3Jk",
    "Basic phc_project",
  ])("leaves out the credential %s", (authorization) =>
    Effect.gen(function* test() {
      const { sent } = yield* forward(path, { ...KEPT, authorization });
      expect(sent).toEqual(KEPT);
    }),
  );

  it.effect("leaves out a personal key wherever it is", () =>
    Effect.gen(function* test() {
      const { sent } = yield* forward(path, {
        ...KEPT,
        referer: "https://openhawk.test/?personal_api_key=phx_personal",
        "x-api-key": "phx_personal",
      });
      expect(sent).toEqual(KEPT);
      const [bare = ""] = path.split("?");
      const { url } = yield* forward(
        `${bare}?v=2&personal_api_key=old&token=phc_a&key=ph%78_personal&ip=1&q=a%20b+c`,
        KEPT,
      );
      expect(url).toBe(
        `https://us.i.example.com${bare}?v=2&token=phc_a&ip=1&q=a%20b+c`,
      );
    }),
  );

  it.effect("gives the visitor PostHog's answer without its cookies", () =>
    Effect.gen(function* test() {
      const { response } = yield* forward(path, KEPT);
      expect(response.status).toBe(201);
      expect(response.headers.get("x-from")).toBe("posthog");
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.has("clear-site-data")).toBe(false);
      expect(yield* Effect.promise(() => response.text())).toBe("from PostHog");
    }),
  );

  it.effect("opens PostHog's answer apart from the app's own pages", () =>
    Effect.gen(function* test() {
      const { response } = yield* forward(path, KEPT);
      expect(response.headers.get("content-security-policy")).toBe(
        "img-src 'none', sandbox",
      );
    }),
  );
});
