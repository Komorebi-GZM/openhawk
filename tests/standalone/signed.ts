import { Clock, Effect } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { PUBLISHED_KID, UNPUBLISHED_KID } from "./access-stand-in.ts";
import type { TokenRequest } from "./access-stand-in.ts";
import {
  ACCESS_AUD,
  ACCESS_TEAM_DOMAIN,
  OUTSIDER,
  OWNER,
} from "./endpoints.ts";

type Signing = Partial<typeof TokenRequest.Type>;

export const signed = Effect.fn("signed")(function* signed(
  email: string,
  change: Signing = {},
) {
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const body: typeof TokenRequest.Type = {
    kid: change.kid ?? PUBLISHED_KID,
    header: {
      alg: "RS256",
      kid: change.kid ?? PUBLISHED_KID,
      typ: "JWT",
      ...change.header,
    },
    claims: {
      iss: ACCESS_TEAM_DOMAIN,
      aud: [ACCESS_AUD],
      email,
      sub: email,
      type: "app",
      iat: now,
      nbf: now,
      exp: now + 600,
      ...change.claims,
    },
  };
  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${ACCESS_TEAM_DOMAIN}/token`).pipe(
      HttpClientRequest.bodyJsonUnsafe(body),
    ),
  ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
  return yield* response.text;
});

const swappedClaims = (signedFor: string, claimsOf: string) => {
  const [head = "", , signature = ""] = signedFor.split(".");
  const [, claims = ""] = claimsOf.split(".");
  return `${head}.${claims}.${signature}`;
};

export const refusedTokens = Effect.fn("refusedTokens")(function* refusedTokens(
  audience: string,
) {
  const forApp = (email: string, change: Signing = {}) =>
    signed(email, { ...change, claims: { aud: [audience], ...change.claims } });
  const owner = yield* forApp(OWNER);
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  return [
    yield* forApp(OUTSIDER),
    yield* forApp(OWNER, { claims: { aud: ["b".repeat(64)] } }),
    yield* forApp(OWNER, { claims: { aud: "b".repeat(64) } }),
    yield* forApp(OWNER, {
      claims: { iss: "https://other.cloudflareaccess.com" },
    }),
    yield* forApp(OWNER, { claims: { exp: now - 1 } }),
    yield* forApp(OWNER, { claims: { nbf: now + 3600 } }),
    yield* forApp(OWNER, { kid: UNPUBLISHED_KID }),
    yield* forApp(OWNER, { header: { alg: "HS256" } }),
    yield* forApp(OWNER, { header: { alg: "none" } }),
    swappedClaims(yield* forApp(OUTSIDER), owner),
    `${owner.split(".").slice(0, 2).join(".")}.`,
    "not-a-token",
  ];
});
