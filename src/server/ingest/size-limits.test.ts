import { gzipSync } from "node:zlib";

import { effect, expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import * as app from "../testing/app.ts";
import { capturing } from "./capture-v1.test-support.ts";
import { MAX_EVENT_BYTES } from "./decode-body.ts";

const MB = 1024 * 1024;

const eventOf = (bytes: number) =>
  JSON.stringify({
    event: "x",
    properties: { token: "phc_a", distinct_id: "u", pad: "x".repeat(bytes) },
  });

const post = (path: string, body: BodyInit) =>
  app.call(path, { method: "POST", body });

const refusal = (reason: string) => ({
  status: 413,
  type: "text/plain; charset=utf-8",
  text: `maximum event size exceeded: ${reason}`,
});

const shape = ({ status, headers, text }: app.Answer) => ({
  status,
  type: headers["content-type"],
  text,
});

layer(app.testApp)("PostHog's size limits", (it) => {
  it.effect.each(["/e/", "/batch/"])(
    "refuses a body over 6 MiB on %s",
    (path) =>
      Effect.gen(function* test() {
        expect(shape(yield* post(path, eventOf(7 * MB)))).toEqual(
          refusal("Request body exceeds limit of 6291456 bytes"),
        );
      }),
  );

  // posthog-python 7.0.0 consumer.py:16-20: 5 MiB, and one more event of up to 900 KiB
  it.effect("accepts the largest batch that the Python SDK sends", () =>
    Effect.gen(function* test() {
      const { written, sink } = capturing();
      const pad = "x".repeat(890 * 1024);
      const body = JSON.stringify({
        api_key: "phc_a",
        batch: Array.from({ length: 6 }, () => ({
          event: "x",
          distinct_id: "u",
          properties: { pad },
        })),
      });
      expect(body.length).toBeGreaterThan(5 * MB);
      const answer = yield* app.call(
        "/batch/",
        { method: "POST", body },
        { sink },
      );
      expect(answer.status).toBe(200);
      expect(written).toHaveLength(6);
    }),
  );

  it.effect("refuses a gzip body that inflates past 6 MiB", () =>
    Effect.gen(function* test() {
      const answer = shape(
        yield* post("/e/?compression=gzip-js", gzipSync(eventOf(7 * MB))),
      );
      expect(answer.status).toBe(413);
      expect(answer.text).toMatch(
        /^maximum event size exceeded: Decompressed payload would exceed 6291456 bytes \(got (?<got>\d+) bytes\)$/u,
      );
      expect(
        Number(/got (?<got>\d+)/u.exec(answer.text)?.groups?.["got"]),
      ).toBeGreaterThan(6_291_456);
    }),
  );

  it.effect(
    "refuses a single event over MAX_EVENT_BYTES (the Pipelines row cap)",
    () =>
      Effect.gen(function* test() {
        expect(shape(yield* post("/e/", eventOf(1_100_000)))).toEqual(
          refusal("Event rejected by kafka during send"),
        );
        expect((yield* post("/e/", eventOf(900_000))).status).toBe(200);
      }),
  );

  it.effect(
    "leaves an event's own sent_at out of its size, as PostHog does",
    () =>
      Effect.gen(function* test() {
        const body = JSON.stringify({
          event: "x",
          sent_at: "2026-12-07T12:00:00.000Z".padEnd(200),
          properties: {
            token: "phc_a",
            distinct_id: "u",
            pad: "x".repeat(MAX_EVENT_BYTES - 71),
          },
        });
        expect((yield* post("/e/", body)).status).toBe(200);
        expect(
          shape(yield* post("/e/", body.replace('"pad":"', '"pad":"x'))),
        ).toEqual(refusal("Event rejected by kafka during send"));
      }),
  );

  it.effect("gives /s/ a 2 MiB uncompressed limit", () =>
    Effect.gen(function* test() {
      const body = eventOf(2 * MB);
      expect(shape(yield* post("/s/", body))).toEqual(
        refusal(
          `Uncompressed payload size limit 2097152 exceeded: ${new TextEncoder().encode(body).byteLength}`,
        ),
      );
    }),
  );

  it.effect("stops inflating a gzip body on /s/ at its 2 MiB limit", () =>
    Effect.gen(function* test() {
      const answer = shape(
        yield* post("/s/?compression=gzip-js", gzipSync(Buffer.alloc(64 * MB))),
      );
      expect(answer.status).toBe(413);
      expect(answer.text).toMatch(
        /^maximum event size exceeded: Decompressed payload would exceed 2097152 bytes \(got (?<got>\d+) bytes\)$/u,
      );
      expect(
        Number(/got (?<got>\d+)/u.exec(answer.text)?.groups?.["got"]),
      ).toBeLessThan(2.1 * MB);
    }),
  );

  it.effect("stops reading a body on /s/ just past its 2 MiB limit", () =>
    Effect.gen(function* test() {
      expect(shape(yield* post("/s/", eventOf(3 * MB)))).toEqual(
        refusal("Request body exceeds limit of 2162688 bytes"),
      );
    }),
  );
});

effect("limits batch cardinality before processing events", () =>
  Effect.gen(function* () {
    const batch = Array.from({ length: 2001 }, () => ({
      event: "visit",
      distinct_id: "demo",
    }));
    expect(
      (yield* post("/batch/", JSON.stringify({ batch, api_key: "phc_a" })))
        .status,
    ).toBe(413);
  }).pipe(Effect.provide(app.testApp)),
);
