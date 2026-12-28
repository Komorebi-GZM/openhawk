import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import { pathAsSent } from "./app.ts";
import type { Sent, TestResources } from "./testing/app.ts";
import * as app from "./testing/app.ts";
import { configDatabase } from "./testing/config-authority.ts";

const ORIGIN = "http://localhost:3001";

const RANDOM_FLAG_FIELDS =
  /"(?<field>requestId|evaluatedAt)":(?:"[^"]*"|\d+)/gu;
const RANDOM = '"$<field>":"<random>"';

const call = (
  path: string,
  sent: Sent = {},
  resources: Partial<TestResources> = {},
) =>
  app.call(path, sent, { ...configDatabase(path), ...resources }).pipe(
    Effect.map((answer) => ({
      status: answer.status,
      headers: Object.fromEntries(
        Object.entries(answer.headers)
          .filter(([name]) => name !== "content-length")
          .toSorted(([left], [right]) => left.localeCompare(right)),
      ),
      body: answer.text.replaceAll(RANDOM_FLAG_FIELDS, RANDOM),
    })),
  );

const CAPTURE = JSON.stringify({
  event: "x",
  properties: { token: "phc_a", distinct_id: "u", $snapshot_data: [] },
});

layer(app.testApp)("routing, as the Worker answers it", (it) => {
  it("keeps a path of very many slashes in time", () => {
    const path = `/e${"/".repeat(500_000)}x`;
    expect(pathAsSent(`${path}?a=b`)).toBe(`${path}?a=b`);
  });

  it.effect("answers ingest preflights with CORS", () =>
    Effect.gen(function* test() {
      expect(
        yield* call("/e/", {
          method: "OPTIONS",
          headers: {
            origin: ORIGIN,
            "access-control-request-headers": "content-type",
          },
        }),
      ).toMatchInlineSnapshot(`
        {
          "body": "",
          "headers": {
            "access-control-allow-credentials": "true",
            "access-control-allow-headers": "content-type",
            "access-control-allow-methods": "GET,POST,OPTIONS",
            "access-control-allow-origin": "http://localhost:3001",
            "vary": "Origin",
          },
          "status": 200,
        }
      `);
      expect(yield* call("/array/phc_a/config.js", { method: "OPTIONS" }))
        .toMatchInlineSnapshot(`
        {
          "body": "",
          "headers": {
            "access-control-allow-headers": "*",
            "access-control-allow-methods": "GET,POST,OPTIONS",
            "access-control-allow-origin": "*",
          },
          "status": 200,
        }
      `);
    }),
  );

  it.effect(
    "captures on every SDK path, with and without trailing slashes",
    () =>
      Effect.gen(function* test() {
        const paths = [
          "/e",
          "/e/",
          "/e//",
          "/i/v0/e/",
          "/batch",
          "/s/",
          "/capture/",
        ];
        const results = yield* Effect.all(
          paths.map((path) =>
            call(path, {
              method: "POST",
              body: CAPTURE,
              headers: { origin: ORIGIN },
            }),
          ),
        );
        expect(
          new Set(results.map((result) => JSON.stringify(result))).size,
        ).toBe(1);
        expect(results[0]).toMatchInlineSnapshot(`
        {
          "body": "{"status":"Ok"}",
          "headers": {
            "access-control-allow-credentials": "true",
            "access-control-allow-origin": "http://localhost:3001",
            "content-type": "application/json",
            "vary": "Origin",
          },
          "status": 200,
        }
      `);
      }),
  );

  it.effect("refuses an empty capture body in plain text", () =>
    Effect.gen(function* test() {
      expect(yield* call("/e/", { method: "POST", body: "" }))
        .toMatchInlineSnapshot(`
        {
          "body": "request missing data payload",
          "headers": {
            "access-control-allow-origin": "*",
            "content-type": "text/plain; charset=utf-8",
          },
          "status": 400,
        }
      `);
    }),
  );

  it.effect(
    "answers GET on capture paths as a missing payload and refuses other methods, with CORS",
    () =>
      Effect.gen(function* test() {
        expect(yield* call("/e/", { headers: { origin: ORIGIN } }))
          .toMatchInlineSnapshot(`
        {
          "body": "request missing data payload",
          "headers": {
            "access-control-allow-credentials": "true",
            "access-control-allow-origin": "http://localhost:3001",
            "content-type": "text/plain; charset=utf-8",
            "vary": "Origin",
          },
          "status": 400,
        }
      `);
        expect(yield* call("/batch", { method: "PUT" })).toMatchInlineSnapshot(`
        {
          "body": "Method Not Allowed",
          "headers": {
            "access-control-allow-origin": "*",
            "content-type": "text/plain;charset=UTF-8",
          },
          "status": 405,
        }
      `);
      }),
  );

  it.effect("answers flags on every method, in the shape v asks for", () =>
    Effect.gen(function* test() {
      expect(
        yield* call("/flags/?v=2", {
          method: "POST",
          body: '{"token":"phc_a","distinct_id":"u"}',
          headers: { origin: ORIGIN },
        }),
      ).toMatchInlineSnapshot(`
        {
          "body": "{"errorsWhileComputingFlags":false,"flags":{},"requestId":"<random>","evaluatedAt":"<random>"}",
          "headers": {
            "access-control-allow-credentials": "true",
            "access-control-allow-origin": "http://localhost:3001",
            "content-type": "application/json",
            "vary": "Origin",
          },
          "status": 200,
        }
      `);
      expect(yield* call("/flags/?v=2")).toMatchInlineSnapshot(`
        {
          "body": "{"errorsWhileComputingFlags":false,"flags":{},"requestId":"<random>","evaluatedAt":"<random>","isAuthenticated":false,"supportedCompression":["gzip","gzip-js"],"sessionRecording":false,"toolbarParams":{},"config":{"enable_collect_everything":true}}",
          "headers": {
            "access-control-allow-origin": "*",
            "content-type": "application/json",
          },
          "status": 200,
        }
      `);
    }),
  );

  it.effect("serves the remote config on any method, token as sent", () =>
    Effect.gen(function* test() {
      const json = yield* call("/array/phc_a/config/", {
        headers: { origin: ORIGIN },
      });
      expect({ ...json, body: json.body.length }).toMatchInlineSnapshot(`
        {
          "body": 582,
          "headers": {
            "access-control-allow-credentials": "true",
            "access-control-allow-origin": "http://localhost:3001",
            "cache-control": "no-store",
            "content-type": "application/json",
            "vary": "Origin, Referer",
          },
          "status": 200,
        }
      `);
      const script = yield* call("/array/phc%20x/config.js", {
        method: "POST",
      });
      expect(script.status).toBe(200);
      expect(script.headers).toMatchInlineSnapshot(`
        {
          "access-control-allow-origin": "*",
          "cache-control": "no-store",
          "content-type": "application/javascript",
          "vary": "Origin, Referer",
        }
      `);
      expect(script.body).toContain(`_POSTHOG_REMOTE_CONFIG["phc%20x"]`);
      const long = yield* call(`/array/phc_${"a".repeat(200)}/config`);
      expect(long.status).toBe(200);
    }),
  );

  it.effect("404s a static name with no asset, with CORS", () =>
    Effect.gen(function* test() {
      expect(
        yield* call("/static/Foo_Bar.css", { headers: { origin: ORIGIN } }),
      ).toMatchInlineSnapshot(`
          {
            "body": "",
            "headers": {
              "access-control-allow-credentials": "true",
              "access-control-allow-origin": "http://localhost:3001",
              "cache-control": "no-store",
              "vary": "Origin",
            },
            "status": 404,
          }
        `);
      expect(yield* call("/static/1.395.0/recorder.js")).toMatchInlineSnapshot(`
            {
              "body": "",
              "headers": {
                "access-control-allow-origin": "*",
                "cache-control": "no-store",
              },
              "status": 404,
            }
          `);
    }),
  );

  it.effect("answers 500 on API paths when there is no database", () =>
    Effect.gen(function* test() {
      expect(yield* call("/api/projects/1/persons/")).toMatchInlineSnapshot(`
        {
          "body": "{"type":"server_error","code":"error","detail":"A server error occurred.","attr":null}",
          "headers": {
            "cache-control": "private, no-store",
            "content-type": "application/json",
          },
          "status": 500,
        }
      `);
      expect(
        yield* call("/api/environments/@current/query", { method: "POST" }),
      ).toMatchInlineSnapshot(`
        {
          "body": "{"type":"server_error","code":"error","detail":"A server error occurred.","attr":null}",
          "headers": {
            "cache-control": "private, no-store",
            "content-type": "application/json",
          },
          "status": 500,
        }
      `);
      expect(yield* call("/api/projects/1/session_recordings/s1/snapshots"))
        .toMatchInlineSnapshot(`
        {
          "body": "{"type":"server_error","code":"error","detail":"A server error occurred.","attr":null}",
          "headers": {
            "cache-control": "private, no-store",
            "content-type": "application/json",
          },
          "status": 500,
        }
      `);
    }),
  );
});

layer(app.testApp)("paths the Worker doesn't serve", (it) => {
  it.effect.each([
    ["/", "GET"],
    ["/static", "GET"],
    ["/static/", "GET"],
    ["//e", "POST"],
    ["/E", "POST"],
    ["/e;x", "POST"],
    ["/%65", "POST"],
    ["/e/x", "POST"],
    ["/array/phc_a/config.json", "GET"],
    ["/API/projects/1/persons", "GET"],
    ["/query", "POST"],
  ] as const)("answers %s (%s) with a 404", ([path, method]) =>
    Effect.gen(function* test() {
      expect(yield* call(path, { method })).toEqual({
        status: 404,
        headers: {},
        body: "",
      });
    }),
  );

  it.effect.each([
    ["/api/projects/1/unknown", "GET"],
    ["/api/projects/1/persons/a/b", "GET"],
    ["/api//projects/1/persons", "GET"],
    ["/api/users/@me", "GET"],
  ] as const)(
    "hands unknown API path %s (%s) to the API, which needs the database",
    ([path, method]) =>
      Effect.gen(function* test() {
        expect(yield* call(path, { method })).toMatchObject({ status: 500 });
      }),
  );
});
