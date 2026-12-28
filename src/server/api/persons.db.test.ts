import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import type { CallInit } from "../testing/persons-fixture.ts";
import {
  ANON,
  call,
  ErrorBody,
  personIdOf,
  resetPersons,
} from "../testing/persons-fixture.ts";

beforeEach(() => resetPersons);

const expectAnonymousIdFindsUser1 = (path: string) =>
  Effect.gen(function* expectUser1() {
    const { status, body } = yield* call(path);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      next: null,
      previous: null,
      results: [
        {
          type: "person",
          distinct_ids: ["user-1", ANON],
          name: "user-1",
          is_identified: true,
          matched_recordings: [],
          value_at_data_point: null,
        },
      ],
    });
  });

const routeLayer = Layer.merge(adminLayer, testApp);

layer(routeLayer, { excludeTestServices: true })("persons API", (it) => {
  it.effect.each<readonly [string, CallInit, number, string]>([
    ["no key", { key: null }, 401, "not_authenticated"],
    ["an unknown key", { key: "phx_nope" }, 401, "authentication_failed"],
  ])("rejects %s", ([, init, status, code]) =>
    Effect.gen(function* test() {
      const response = yield* call("/1/persons/", init);
      expect(response.status).toBe(status);
      expect(response.body).toMatchObject({ code, attr: null });
    }),
  );

  it.effect("limits both search and property filter length", () =>
    Effect.gen(function* () {
      const value = "a".repeat(1025);
      const properties = encodeURIComponent(
        JSON.stringify([{ key: "name", operator: "regex", value }]),
      );
      expect((yield* call(`/1/persons/?properties=${properties}`)).status).toBe(
        400,
      );
      expect((yield* call(`/1/persons/?search=${value}`)).status).toBe(400);
    }),
  );

  it.effect.each([
    [["5", "10"], 200],
    [[10, 5], 400],
    [[5, "ten"], 400],
    [[true, 5], 400],
    [[5], 400],
    [5, 400],
  ] as const)("answers a range of %j with %i", ([value, status]) =>
    Effect.gen(function* () {
      for (const operator of ["between", "not_between"]) {
        const properties = encodeURIComponent(
          JSON.stringify([{ key: "age", operator, value }]),
        );
        expect(
          (yield* call(`/1/persons/?properties=${properties}`)).status,
        ).toBe(status);
      }
    }),
  );

  it.effect("refuses another project's id", () =>
    Effect.gen(function* test() {
      expect((yield* call("/2/persons/")).status).toBe(403);
    }),
  );

  it.effect("finds a person by distinct id, identified id first", () =>
    Effect.gen(function* test() {
      yield* expectAnonymousIdFindsUser1(`/1/persons/?distinct_id=${ANON}`);
      yield* expectAnonymousIdFindsUser1(
        `/@current/persons?distinct_id=${ANON}`,
      );
      const missing = yield* call("/1/persons/?distinct_id=nobody");
      expect(missing.body).toMatchObject({ results: [] });
    }),
  );

  it.effect("retrieves one person, 404s an unknown one, 400s a non-id", () =>
    Effect.gen(function* test() {
      const id = yield* personIdOf("user-2");
      const retrieved = yield* call(`/1/persons/${id}/`);
      expect(retrieved.body).not.toHaveProperty("is_identified");
      expect(Schema.is(Schema.Struct({ id: Schema.Int }))(retrieved.body)).toBe(
        true,
      );
      expect(retrieved).toMatchObject({
        status: 200,
        body: {
          uuid: id,
          distinct_ids: ["user-2"],
          created_at: "2026-12-07T12:00:00Z",
          last_seen_at: "2026-12-07T12:00:00Z",
        },
      });
      const unknown = yield* call(
        "/1/persons/00000000-0000-4000-8000-000000000000/",
      );
      expect(unknown).toMatchObject({
        status: 404,
        body: { code: "not_found", detail: "Not found." },
      });
      const deleted = yield* call(
        "/1/persons/00000000-0000-4000-8000-000000000000/",
        { method: "DELETE" },
      );
      expect(deleted).toMatchObject({
        status: 404,
        body: { detail: "Not found." },
      });
      expect((yield* call("/1/persons/user-2/")).status).toBe(400);
    }),
  );

  it.effect.each<readonly [object, string]>([
    [{ ids: ["a"], distinct_ids: ["b"] }, "not both"],
    [{}, "You need to specify either distinct_ids or ids"],
    [{ ids: Array.from({ length: 1001 }, () => "x") }, "1000 ids"],
    [{ distinct_ids: [""] }, "distinct_ids must be non-empty"],
    [{ distinct_ids: ["ok", "  \t"] }, "distinct_ids must be non-empty"],
    [{ distinct_ids: ["a\u0000b"] }, "distinct_ids must be non-empty"],
    [{ distinct_ids: ["\uD800"] }, "distinct_ids must be non-empty"],
  ])("validates bulk_delete bodies %#", ([body, detail]) =>
    Effect.gen(function* test() {
      const response = yield* call("/1/persons/bulk_delete/", {
        method: "POST",
        body,
      });
      expect(response.status).toBe(400);
      expect(
        (yield* Schema.decodeUnknownEffect(ErrorBody)(response.body)).detail,
      ).toContain(detail);
    }),
  );

  it.effect("405s other methods", () =>
    Effect.gen(function* test() {
      expect((yield* call("/1/persons/", { method: "POST" })).status).toBe(405);
    }),
  );

  it.effect("reads path segments as sent, without percent-decoding them", () =>
    Effect.gen(function* test() {
      expect((yield* call("/%40current/persons/")).status).toBe(404);
      const encoded = yield* call("/1/persons/a%20b/");
      expect(encoded.status).toBe(400);
      expect(
        (yield* Schema.decodeUnknownEffect(ErrorBody)(encoded.body)).detail,
      ).toBe(
        "The ID provided does not look like a personID. If you are using a distinctId, please use /persons?distinct_id=a%20b instead.",
      );
      const long = yield* call(`/1/persons/${"x".repeat(200)}/`);
      expect(long.status).toBe(400);
    }),
  );
});
