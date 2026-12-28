import { Effect, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
} as const;

export const PUBLISHED_KID = "published";
export const UNPUBLISHED_KID = "unpublished";

export const TokenRequest = Schema.Struct({
  kid: Schema.Literals([PUBLISHED_KID, UNPUBLISHED_KID]),
  header: Schema.Record(Schema.String, Schema.Unknown),
  claims: Schema.Record(Schema.String, Schema.Unknown),
});

const generate = Effect.promise(() =>
  crypto.subtle.generateKey(RSA, true, ["sign", "verify"]),
);

const encodeJson = (value: unknown) => Base64Url.encode(JSON.stringify(value));

export const accessStandIn = Effect.gen(function* () {
  const keys = {
    [PUBLISHED_KID]: yield* generate,
    [UNPUBLISHED_KID]: yield* generate,
  };
  const published = yield* Effect.promise(() =>
    crypto.subtle.exportKey("jwk", keys[PUBLISHED_KID].publicKey),
  );
  const certs = HttpServerResponse.json({
    keys: [{ ...published, kid: PUBLISHED_KID, alg: "RS256", use: "sig" }],
  });
  const token = Effect.gen(function* () {
    const request = yield* HttpServerRequest.schemaBodyJson(TokenRequest);
    const signingInput = `${encodeJson(request.header)}.${encodeJson(request.claims)}`;
    const signature = yield* Effect.promise(() =>
      crypto.subtle.sign(
        RSA.name,
        keys[request.kid].privateKey,
        new TextEncoder().encode(signingInput),
      ),
    );
    return HttpServerResponse.text(
      `${signingInput}.${Base64Url.encode(new Uint8Array(signature))}`,
    );
  });
  return HttpRouter.addAll([
    HttpRouter.route("GET", "/cdn-cgi/access/certs", certs),
    HttpRouter.route("POST", "/token", token),
    HttpRouter.route("GET", "/", Effect.succeed(HttpServerResponse.text("ok"))),
  ]);
});
