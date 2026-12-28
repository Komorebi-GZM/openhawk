import { Effect } from "effect";
import { Base64Url } from "effect/encoding";

export const AUDIENCE = "b".repeat(64);
const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
} as const;

const encode = (value: unknown) => Base64Url.encode(JSON.stringify(value));

export const signer = (kid: string) =>
  Effect.gen(function* () {
    const { publicKey, privateKey } = yield* Effect.promise(() =>
      crypto.subtle.generateKey(RSA, true, ["sign", "verify"]),
    );
    const jwk = yield* Effect.promise(() =>
      crypto.subtle.exportKey("jwk", publicKey),
    );
    const request = (teamDomain: string, email: string) =>
      Effect.gen(function* () {
        const input = `${encode({ alg: "RS256", kid })}.${encode({
          iss: teamDomain,
          aud: [AUDIENCE],
          exp: 1_000_000,
          email,
        })}`;
        const signature = yield* Effect.promise(() =>
          crypto.subtle.sign(
            RSA.name,
            privateKey,
            new TextEncoder().encode(input),
          ),
        );
        return new Request("https://openhawk.example.com/", {
          headers: {
            "cf-access-jwt-assertion": `${input}.${Base64Url.encode(new Uint8Array(signature))}`,
          },
        });
      });
    return { jwk: { ...jwk, kid }, request };
  });
