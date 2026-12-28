import { gzipSync } from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http";

import {
  decodeBody,
  decodeCapture,
  EVENT_LIMITS,
  MAX_BODY_BYTES,
  MAX_JSON_CONTAINERS,
  MAX_JSON_DEPTH,
} from "./decode-body.ts";
import { BadRequest, PayloadTooLarge } from "./errors.ts";

const event = { event: "$pageview", properties: { token: "phc_x" } };
const json = JSON.stringify([event]);
const base64 = Buffer.from(json, "utf8").toString("base64");

const post = (path: string, body: BodyInit, headers: HeadersInit = {}) =>
  new Request(`https://openhawk.test${path}`, {
    method: "POST",
    body,
    headers,
  });

const decode = (request: Request) =>
  decodeBody(HttpServerRequest.fromWeb(request), EVENT_LIMITS);
const fail = (request: Request) => Effect.flip(decode(request));

const wrapped = (text: string) => gzipSync(text).toString("base64");

describe("decodeBody", () => {
  it.effect("reads base64 without its padding or split by whitespace", () =>
    Effect.gen(function* test() {
      const unpadded = btoa('{"event":"x"}').replace(/=+$/u, "");
      expect(unpadded.length % 4).not.toBe(0);
      expect(yield* decode(post("/e/?compression=base64", unpadded))).toEqual({
        event: "x",
      });
      const split = `${base64.slice(0, 8)} \t${base64.slice(8)}`;
      expect(yield* decode(post("/e/?compression=base64", split))).toEqual([
        event,
      ]);
    }),
  );

  it.effect("refuses a capture that isn't UTF-8", () =>
    Effect.gen(function* test() {
      const latin1 = Buffer.from('{"distinct_id":"café"}', "latin1");
      const sent = [
        post("/e/", latin1),
        post("/e/", gzipSync(latin1)),
        post("/e/", latin1.toString("base64")),
      ];
      for (const request of sent) {
        const error = yield* Effect.flip(
          decodeCapture(HttpServerRequest.fromWeb(request), EVENT_LIMITS),
        );
        expect(error).toBeInstanceOf(BadRequest);
      }
      expect(yield* decode(post("/flags/", latin1))).toEqual({
        distinct_id: "caf\u{FFFD}",
      });
    }),
  );

  it.effect("rejects bad base64", () =>
    Effect.gen(function* test() {
      for (const body of ["eyJ9e", "ey=J", "e*J9"]) {
        const error = yield* fail(post("/e/?compression=base64", body));
        expect(error).toBeInstanceOf(BadRequest);
        expect(error.message).toBe("failed to decode request: invalid base64");
      }
    }),
  );

  it.effect("parses plain JSON", () =>
    Effect.gen(function* test() {
      expect(yield* decode(post("/e/", json))).toEqual([event]);
    }),
  );

  it.effect("keeps every digit of long numeric distinct_ids", () =>
    Effect.gen(function* test() {
      const ids = [
        "804392174863417345",
        "804392174863417346",
        "9007199254740993",
      ];
      const events = ids.map(
        (id) =>
          `{"distinct_id":${id},"$distinct_id":${id},"properties":{"distinct_id":${id}}}`,
      );
      expect(yield* decode(post("/batch/", `[${events.join(",")}]`))).toEqual(
        ids.map((id) => ({
          distinct_id: id,
          $distinct_id: id,
          properties: { distinct_id: id },
        })),
      );
    }),
  );

  it.effect("keeps every digit of the ID that an event merges", () =>
    Effect.gen(function* test() {
      const id = "9007199254740993";
      const sent = (name: string, key: string) =>
        `{"properties":{"${key}":${id}},"event":"${name}"}`;
      const merging = [
        ["$identify", "$anon_distinct_id"],
        ["$create_alias", "alias"],
        ["$merge_dangerously", "alias"],
      ] as const;
      for (const [name, key] of merging) {
        expect(yield* decode(post("/e/", sent(name, key)))).toEqual({
          event: name,
          properties: { [key]: id },
        });
      }
      expect(yield* decode(post("/e/", sent("order", "alias")))).toEqual({
        event: "order",
        properties: { alias: 9_007_199_254_740_992 },
      });
    }),
  );

  it.effect("keeps every digit of long numeric group keys", () =>
    Effect.gen(function* test() {
      const id = "9007199254740993";
      const body = `{"properties":{"$group_key":${id},"$groups":{"company":${id},"size":7},"$group_set":{"company":${id}}}}`;
      expect(yield* decode(post("/e/", body))).toEqual({
        properties: {
          $group_key: id,
          $groups: { company: id, size: 7 },
          $group_set: { company: 9_007_199_254_740_992 },
        },
      });
    }),
  );

  it.effect("leaves other numbers as they are", () =>
    Effect.gen(function* test() {
      const body = '{"distinct_id":42,"total":9007199254740993}';
      expect(yield* decode(post("/e/", body))).toEqual({
        distinct_id: 42,
        total: 9_007_199_254_740_992,
      });
    }),
  );

  it.effect("gunzips when the query says gzip-js", () =>
    Effect.gen(function* test() {
      const body = gzipSync(json);
      expect(yield* decode(post("/e/?compression=gzip-js", body))).toEqual([
        event,
      ]);
    }),
  );

  it.effect("gunzips a body in base64, up to the same limit", () =>
    Effect.gen(function* test() {
      for (const path of ["/e/", "/e/?compression=gzip-js"]) {
        expect(yield* decode(post(path, wrapped(json)))).toEqual([event]);
        const bomb = wrapped("x".repeat(MAX_BODY_BYTES + 1));
        expect(yield* fail(post(path, bomb))).toBeInstanceOf(PayloadTooLarge);
      }
    }),
  );

  it.effect("gunzips on the magic bytes alone", () =>
    Effect.gen(function* test() {
      expect(yield* decode(post("/i/v0/e/", gzipSync(json)))).toEqual([event]);
    }),
  );

  it.effect("gunzips on Content-Encoding (posthog-node)", () =>
    Effect.gen(function* test() {
      const request = post("/batch/", gzipSync(json), {
        "content-encoding": "gzip",
      });
      expect(yield* decode(request)).toEqual([event]);
    }),
  );

  it.effect("reads a base64 data= form (posthog-js fetch)", () =>
    Effect.gen(function* test() {
      const request = post(
        "/e/?compression=base64",
        `data=${encodeURIComponent(base64)}`,
        { "content-type": "application/x-www-form-urlencoded" },
      );
      expect(yield* decode(request)).toEqual([event]);
    }),
  );

  it.effect.each([
    ["base64 whose + isn't escaped", "eyJxIjoifn4+Pn4ifQ=="],
    ["plain JSON", '{"q":"~~>>~"}'],
  ])("reads %s from a form marked as base64", ([, data]) =>
    Effect.gen(function* test() {
      const request = post("/e/", `data=${data}&compression=base64`, {
        "content-type": "application/x-www-form-urlencoded",
      });
      expect(yield* decode(request)).toEqual({ q: "~~>>~" });
    }),
  );

  // compressToBase64 of lz-string 1.5.0
  it.effect.each([
    [
      "N4IgpgbmB2AuIC4QENVvRkAaE1kFsxEQBLgAkFPTQGnMQBfIA===",
      { event: "a".repeat(15), name: "é 日本" },
    ],
    [
      "N4IghgDglg+g1gUwJ4gFwggCwMYwG4CMIANCAnggHYAuaIeUCA7iSACZQDO1Ul21MKGzphKlEAF8gA==",
      { api_key: "phc_v1", event: "view", distinct_id: "ann" },
    ],
  ] as const)("reads LZ64 from a form or the address: %s", ([data, value]) =>
    Effect.gen(function* test() {
      const inForm = { "content-type": "application/x-www-form-urlencoded" };
      const search = new URLSearchParams({ data }).toString();
      for (const request of [
        post("/e/?compression=lz64", search, inForm),
        post("/e/", `data=${data}&compression=lz-string`, inForm),
        post("/e/?compression=lz64", data),
        new Request(`https://openhawk.test/e/?compression=lz64&${search}`),
      ]) {
        expect(
          yield* decodeCapture(
            HttpServerRequest.fromWeb(request),
            EVENT_LIMITS,
          ),
        ).toEqual(value);
      }
    }),
  );

  it.effect("limits what LZ64 unpacks to, and refuses broken LZ64", () =>
    Effect.gen(function* test() {
      const eight = "IY0o";
      for (const [uncompressedBytes, refusal] of [
        [7, PayloadTooLarge],
        [8, BadRequest],
      ] as const) {
        expect(
          yield* Effect.flip(
            decodeBody(
              HttpServerRequest.fromWeb(post("/e/?compression=lz64", eight)),
              { bodyBytes: 100, uncompressedBytes },
            ),
          ),
        ).toBeInstanceOf(refusal);
      }
      for (const broken of ["N4IghgDglg", "N4*g", "////"]) {
        expect(
          yield* fail(post("/e/?compression=lz64", broken)),
        ).toBeInstanceOf(BadRequest);
      }
    }),
  );

  it.effect("reads a bare base64 body (sendBeacon)", () =>
    Effect.gen(function* test() {
      expect(yield* decode(post("/e/?compression=base64", base64))).toEqual([
        event,
      ]);
    }),
  );

  it.effect("keeps non-ASCII text through base64", () =>
    Effect.gen(function* test() {
      const unicode = { event: "é", properties: { name: "ü日本" } };
      const encoded = Buffer.from(JSON.stringify(unicode)).toString("base64");
      expect(yield* decode(post("/e/?compression=base64", encoded))).toEqual(
        unicode,
      );
    }),
  );

  it.effect("refuses an empty body as missing its payload", () =>
    Effect.gen(function* test() {
      const error = yield* fail(post("/e/", ""));
      expect(error.message).toBe("request missing data payload");
    }),
  );

  it.effect("rejects bad gzip", () =>
    Effect.gen(function* test() {
      const error = yield* fail(post("/e/?compression=gzip-js", "notgzip!"));
      expect(error).toBeInstanceOf(BadRequest);
      expect(error.message).toBe("failed to decode request: invalid GZIP data");
    }),
  );

  it.effect("rejects bad JSON", () =>
    Effect.gen(function* test() {
      const error = yield* fail(post("/batch/", '[{"event":"x"'));
      expect(error.message).toMatch(/^failed to parse request: /u);
    }),
  );
});

describe("the limits of decodeBody", () => {
  it.effect("refuses nesting past the depth cap before parsing", () =>
    Effect.gen(function* test() {
      const deep = `${"[".repeat(MAX_JSON_DEPTH + 1)}${"]".repeat(MAX_JSON_DEPTH + 1)}`;
      const error = yield* fail(post("/batch/", deep));
      expect(error).toBeInstanceOf(BadRequest);
      expect(error.message).toBe(
        `failed to parse request: nesting deeper than ${MAX_JSON_DEPTH} levels`,
      );
      const ok = `${"[".repeat(MAX_JSON_DEPTH)}${"]".repeat(MAX_JSON_DEPTH)}`;
      expect(yield* decode(post("/batch/", ok))).toBeInstanceOf(Array);
    }),
  );

  it.effect("refuses too many objects and arrays before parsing", () =>
    Effect.gen(function* test() {
      const many = `[${Array.from({ length: MAX_JSON_CONTAINERS + 1 }, () => "{}").join(",")}]`;
      const error = yield* fail(post("/batch/", many));
      expect(error.message).toBe(
        `failed to parse request: more than ${MAX_JSON_CONTAINERS} objects and arrays`,
      );
    }),
  );

  it.effect("doesn't count brackets inside strings", () =>
    Effect.gen(function* test() {
      const text = "[".repeat(MAX_JSON_DEPTH + 1);
      const value = { event: text, properties: { quoted: `\\"${text}` } };
      expect(yield* decode(post("/batch/", JSON.stringify([value])))).toEqual([
        value,
      ]);
    }),
  );

  it.effect("names the first number out of range", () =>
    Effect.gen(function* test() {
      const error = yield* fail(
        post(
          "/batch/",
          '{"batch":[{"a":1},{"properties":{"x y":[1,1e400],"z":1e999}}]}',
        ),
      );
      expect(error.message).toBe(
        'failed to parse request: number out of range at batch[1].properties["x y"][1]',
      );
      const root = yield* fail(post("/batch/", "[1e400]"));
      expect(root.message).toBe(
        "failed to parse request: number out of range at [0]",
      );
    }),
  );

  it.effect("rejects a body over the cap", () =>
    Effect.gen(function* test() {
      const error = yield* fail(post("/e/", "x".repeat(MAX_BODY_BYTES + 1)));
      expect(error).toBeInstanceOf(PayloadTooLarge);
    }),
  );

  it.effect("stops reading a streamed body once it passes the cap", () =>
    Effect.gen(function* test() {
      const MIB = 1024 * 1024;
      const chunks = 64;
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          pulled += 1;
          if (pulled > chunks) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(MIB));
        },
      });
      const streaming = { method: "POST", body, duplex: "half" };
      const request = new Request("https://openhawk.test/e/", streaming);
      const error = yield* fail(request);
      expect(error).toBeInstanceOf(PayloadTooLarge);
      expect(pulled).toBeLessThan(chunks);
    }),
  );

  it.effect("rejects a small body that decompresses past the cap", () =>
    Effect.gen(function* test() {
      const bomb = gzipSync("x".repeat(MAX_BODY_BYTES + 1));
      expect(bomb.byteLength).toBeLessThan(MAX_BODY_BYTES);
      const error = yield* fail(post("/e/?compression=gzip-js", bomb));
      expect(error).toBeInstanceOf(PayloadTooLarge);
    }),
  );
});
