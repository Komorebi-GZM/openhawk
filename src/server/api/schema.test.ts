import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";

import * as app from "../testing/app.ts";

const get = (path: string, headers: Record<string, string> = {}) =>
  app.call(path, { headers }).pipe(
    Effect.map((answer) => ({
      status: answer.status,
      contentType: answer.headers["content-type"],
      text: answer.text,
    })),
  );

interface Operation {
  readonly operationId: string;
  readonly tags: readonly string[];
  readonly responses: Readonly<Record<string, unknown>>;
  readonly description?: string;
  readonly summary?: string;
}

interface Document {
  readonly openapi: string;
  readonly info: { readonly title: string; readonly description?: string };
  readonly security?: readonly object[];
  readonly tags: readonly { readonly name: string }[];
  readonly servers: readonly { readonly url: string }[];
  readonly paths: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
  readonly components: {
    readonly securitySchemes: Readonly<Record<string, object>>;
  };
}

const isDocument = (value: unknown): value is Document =>
  typeof value === "object" && value !== null && "paths" in value;

const document = Effect.gen(function* fetchDocument() {
  const body: unknown = JSON.parse((yield* get("/api/schema/")).text);
  if (!isDocument(body)) {
    return yield* Effect.die(new Error("not an OpenAPI document"));
  }
  return body;
});

layer(app.testApp)("/api/schema/", (it) => {
  it.effect("serves the OpenAPI document without a key, as PostHog does", () =>
    Effect.gen(function* test() {
      const response = yield* get("/api/schema/");
      expect(response.status).toBe(200);
      expect(response.contentType).toBe(
        "application/vnd.oai.openapi; charset=utf-8",
      );
      const body = yield* document;
      expect(body.openapi).toMatch(/^3\./u);
      expect(body.info.title).toBe("OpenHawk");
      expect(body.servers).toEqual([{ url: "https://openhawk.test" }]);
      expect(body.components.securitySchemes).toEqual({
        PersonalAPIKeyAuth: { type: "http", scheme: "bearer" },
      });
    }),
  );

  it.effect(
    "answers ?format=json and Accept: application/json with PostHog's JSON media types (https://github.com/tfranzel/drf-spectacular/blob/1a5c44a15b2d06744f49285f1f58992f938a05fa/drf_spectacular/views.py#L51-L53)",
    () =>
      Effect.gen(function* test() {
        expect((yield* get("/api/schema/?format=json")).contentType).toBe(
          "application/vnd.oai.openapi+json; charset=utf-8",
        );
        expect(
          (yield* get("/api/schema/", { accept: "application/json" }))
            .contentType,
        ).toBe("application/json; charset=utf-8");
      }),
  );

  it.effect(
    "lists only success responses, and a tag for each tag its operations use",
    () =>
      Effect.gen(function* test() {
        const body = yield* document;
        const operations = Object.values(body.paths).flatMap((item) =>
          Object.values(item),
        );
        expect(
          operations.flatMap((operation) =>
            Object.keys(operation.responses).filter(
              (status) => Number(status) >= 300,
            ),
          ),
        ).toEqual([]);
        expect(body.tags.map((tag) => tag.name).toSorted()).toEqual(
          [
            ...new Set(operations.flatMap((operation) => operation.tags)),
          ].toSorted(),
        );
        expect(body.security).toBeUndefined();
      }),
  );

  it.effect(
    "writes an integer enum on the integer, as drf-spectacular does",
    () =>
      Effect.gen(function* test() {
        const { text } = yield* get("/api/schema/?format=json");
        expect(text).toContain(
          '"week_start_day":{"anyOf":[{"type":"integer","enum":[0,1]},{"type":"null"}]}',
        );
        expect(text).not.toContain('"allOf":[{"enum"');
      }),
  );

  it.effect("gives each operation its own operationId", () =>
    Effect.gen(function* test() {
      const ids = Object.values((yield* document).paths).flatMap((operations) =>
        Object.values(operations).map((operation) => operation.operationId),
      );
      expect(new Set(ids).size).toBe(ids.length);
    }),
  );

  it.effect(
    "carries no prose: no description or summary on the API, its security scheme or any operation",
    () =>
      Effect.gen(function* test() {
        const body = yield* document;
        expect(body.info.description).toBeUndefined();
        expect(
          Object.values(body.components.securitySchemes).filter(
            (scheme) => "description" in scheme,
          ),
        ).toEqual([]);
        const prose = Object.entries(body.paths).flatMap(([path, operations]) =>
          Object.entries(operations)
            .filter(
              ([, operation]) =>
                operation.description !== undefined ||
                operation.summary !== undefined,
            )
            .map(([method]) => `${method.toUpperCase()} ${path}`),
        );
        expect(prose).toEqual([]);
      }),
  );
});
