import {
  deflateSync,
  gunzipSync,
  gzipSync,
  inflateSync,
  zstdCompressSync,
  zstdDecompressSync,
} from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Ref } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { forwardOrServe } from "./proxy.ts";

const SECRET = "Kq3nT9_vB-7mXw2RzL5cYd8HsJ4pGf6NaQeUtV1oWiM";
const KEY = `phx_${SECRET}`;
const MASKED = `phx_${"x".repeat(SECRET.length)}`;
const LETTERS = "Kq3nT9vB7mXw".repeat(4);
const UUID_ID = "phx_0193f6d2-7c1e-7000-8000-00000000000a";
const SHORT_ID = `phx_${"checkout-".repeat(5).slice(0, 42)}`;
const TOO_LARGE = 28 * 1024 * 1024 + 1;
const TOO_LARGE_TO_OPEN = 6 * 1024 * 1024 + 4;

const forward = (
  path: string,
  body: string | Buffer<ArrayBuffer>,
  headers: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const sent = yield* Ref.make<readonly Buffer[]>([]);
    const encoding = yield* Ref.make<string | null>(null);
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        const raw = "body" in request.body ? request.body.body : undefined;
        const bytes =
          raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.of();
        yield* Ref.update(sent, (all) => [...all, bytes]);
        yield* Ref.set(encoding, request.headers["content-encoding"] ?? null);
        return HttpClientResponse.fromWeb(request, new Response("ok"));
      }),
    );
    const background: Promise<unknown>[] = [];
    const { status } = yield* forwardOrServe(
      new Request(`https://openhawk.test${path}`, {
        method: "POST",
        headers,
        body,
      }),
      { FORWARD_TO: "https://us.i.example.com" },
      {
        waitUntil: (promise: Promise<unknown>) => {
          background.push(promise);
        },
      },
      () => Promise.resolve(new Response(null)),
      { lagBytes: 1024, waitForPrimary: "1 second", afterPrimary: "1 second" },
    ).pipe(Effect.provideService(HttpClient.HttpClient, client));
    yield* Effect.promise(() => Promise.all(background));
    const all = yield* Ref.get(sent);
    return {
      status,
      requests: all.length,
      bytes: all[0] ?? Buffer.of(),
      encoding: yield* Ref.get(encoding),
    };
  });

const json = (key: string) =>
  JSON.stringify({
    api_key: "phc_project",
    batch: [
      {
        event: "ünï 🐗",
        properties: { token: key, text: `it is ${key}, "quoted"` },
      },
    ],
  });
const base64 = (text: string) => Buffer.from(text).toString("base64");
const form = (fields: Readonly<Record<string, string>>) =>
  new URLSearchParams(fields).toString();

const FORM = { "content-type": "application/x-www-form-urlencoded" };
const asSent = (sent: Buffer) => sent;
const zipped = (encoding: string) => ({ "content-encoding": encoding });

const FORMS: readonly (readonly [
  string,
  (key: string) => string | Buffer<ArrayBuffer>,
  Readonly<Record<string, string>>,
  (sent: Buffer) => Buffer,
])[] = [
  ["JSON", json, {}, asSent],
  ["base64", (key) => base64(json(key)), {}, asSent],
  ["a form of JSON", (key) => form({ data: json(key) }), FORM, asSent],
  [
    "a form of base64",
    (key) => form({ data: base64(json(key)), ip: "1" }),
    FORM,
    asSent,
  ],
  [
    "a form that starts like JSON",
    (key) => `[meta]=1&${form({ data: base64(json(key)) })}`,
    FORM,
    asSent,
  ],
  ["a field of a form", (key) => form({ data: "{}", key }), FORM, asSent],
  ["gzip", (key) => gzipSync(json(key)), {}, gunzipSync],
  [
    "a gzip form",
    (key) => gzipSync(form({ data: base64(json(key)) })),
    { ...FORM, ...zipped("gzip") },
    gunzipSync,
  ],
  ["deflate", (key) => deflateSync(json(key)), zipped("deflate"), inflateSync],
  [
    "zstd",
    (key) => zstdCompressSync(json(key)),
    zipped("zstd"),
    zstdDecompressSync,
  ],
];

const OPENED: Readonly<Record<string, (sent: Buffer) => Buffer>> = {
  gzip: gunzipSync,
  deflate: inflateSync,
};
const RESENT_AS: Readonly<Record<string, string>> = { zstd: "gzip" };

describe.each([
  ["a capture", "/e/"],
  ["another SDK request", "/api/surveys/"],
])("the body of %s sent on", (_kind, path) => {
  it.effect.each(FORMS)(
    "is the same but for a personal key in %s",
    ([, write, headers, open]) =>
      Effect.gen(function* () {
        const { bytes, encoding } = yield* forward(path, write(KEY), headers);
        const was = headers["content-encoding"] ?? null;
        expect(encoding).toBe(RESENT_AS[was ?? ""] ?? was);
        const opened = OPENED[encoding ?? ""] ?? open;
        expect(opened(bytes).toString()).toBe(
          open(Buffer.from(write(MASKED))).toString(),
        );
      }),
  );

  it.effect.each(FORMS)(
    "is untouched without a personal key in %s",
    ([, write, headers]) =>
      Effect.gen(function* () {
        const body = write("phx_join");
        const { bytes, encoding } = yield* forward(path, body, headers);
        expect(bytes).toEqual(Buffer.from(body));
        expect(encoding).toBe(headers["content-encoding"] ?? null);
      }),
  );

  it.effect.each([
    [
      String.raw`{"personal_api_key" : "old\"key", "a": 1}`,
      '{"personal_api_key" : "xxxxxxxx", "a": 1}',
      {},
    ],
    ["personal_api_key=old&ip=1", "personal_api_key=&ip=1", FORM],
    [
      `{"a": "\\u0070hx\\u005F\\u004b${SECRET.slice(1)}"}`,
      `{"a": "\\u0070hx\\u005F${"x".repeat(5 + SECRET.length)}"}`,
      {},
    ],
  ] as const)("holds no other spelling of a key: %s", ([body, sent, headers]) =>
    Effect.gen(function* () {
      const { bytes } = yield* forward(path, body, headers);
      expect(bytes.toString()).toBe(sent);
    }),
  );

  it.effect.each([
    ["OpenHawk's key between underscores", `_${KEY}_`, `_${MASKED}x`],
    ["PostHog's key", `phx_${LETTERS}`, `phx_${"x".repeat(LETTERS.length)}`],
    ["an ID with a UUID", UUID_ID, UUID_ID],
    ["an ID one character shorter than a key", SHORT_ID, SHORT_ID],
  ] as const)("tells a key from an ID by its length: %s", ([, text, sent]) =>
    Effect.gen(function* () {
      const { bytes } = yield* forward(path, json(text), {});
      expect(bytes.toString()).toBe(json(sent));
    }),
  );

  it.effect("keeps every other field of a form as it was sent", () =>
    Effect.gen(function* () {
      const [before, after] = [
        "a=%20b+c&&d&=e&f=%zz&?personal_api_key=demo&long=%7Eone%20two%7Ethree",
        "last=%2a".repeat(9),
      ];
      const { bytes } = yield* forward(
        path,
        `${before}&key=%22%70hx_${SECRET}%22&${after}`,
        FORM,
      );
      expect(bytes.toString()).toBe(`${before}&key=%22${MASKED}%22&${after}`);
    }),
  );

  it.effect("sends large JSON on, also after a lot of white space", () =>
    Effect.gen(function* () {
      const body = `${" \n".repeat(64)}["${"a".repeat(TOO_LARGE_TO_OPEN)}"]`;
      const { status, bytes } = yield* forward(path, body, {});
      expect(status).toBe(200);
      expect(bytes.equals(Buffer.from(body))).toBe(true);
    }),
  );

  it.effect.each([
    ["as it is", () => Buffer.alloc(TOO_LARGE), {}],
    ["once unzipped", () => gzipSync(Buffer.alloc(TOO_LARGE)), {}],
    ["as a form", () => Buffer.alloc(TOO_LARGE_TO_OPEN, "a=1&"), FORM],
    ["as a form of many fields", () => "a=1&".repeat(1000), FORM],
    ["as a form of [", () => Buffer.alloc(TOO_LARGE_TO_OPEN, "[=1&"), FORM],
    ["as base64", () => Buffer.alloc(TOO_LARGE_TO_OPEN, "abcd"), {}],
  ] as const)(
    "is refused when it is too large to check %s",
    ([, write, headers]) =>
      Effect.gen(function* () {
        const { status, requests } = yield* forward(path, write(), headers);
        expect({ status, requests }).toEqual({ status: 413, requests: 0 });
      }),
  );
});
