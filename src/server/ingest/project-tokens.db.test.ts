import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { adminLayer } from "../testing/admin-database.ts";
import type { Sent } from "../testing/app.ts";
import * as app from "../testing/app.ts";

const query = (text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe(text));

const send = (path: string, sent: Sent = {}) =>
  Effect.map(app.call(path, sent, { database: adminLayer }), (answer) => ({
    status: answer.status,
    cacheControl: answer.headers["cache-control"] ?? null,
    body: answer.text,
  }));

const flags = (body: unknown) =>
  send("/flags/?v=2", { method: "POST", body: JSON.stringify(body) });

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query("truncate projects restart identity cascade");
    yield* query(
      "insert into projects (token, name) values ('phc_shop', 'shop')",
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, app.testApp), {
  excludeTestServices: true,
})("project tokens", (it) => {
  it.effect("serve the remote config only for a project's token", () =>
    Effect.gen(function* test() {
      expect(yield* send("/array/phc_shop/config")).toMatchObject({
        status: 200,
        cacheControl: "no-store",
      });
      expect(yield* send("/array/phc_shop/config.js")).toMatchObject({
        status: 200,
        cacheControl: "no-store",
      });
      for (const path of [
        "/array/phc_nobody/config",
        "/array/phc_nobody/config.js",
      ]) {
        expect(yield* send(path)).toEqual({
          status: 404,
          cacheControl: null,
          body: "",
        });
      }
    }),
  );

  it.effect("answer flags only for a project's token", () =>
    Effect.gen(function* test() {
      for (const body of [
        { token: "phc_shop", distinct_id: "u" },
        { api_key: "phc_shop", distinct_id: "u" },
        { $token: "phc_shop", distinct_id: "u" },
      ]) {
        expect(yield* flags(body)).toMatchObject({ status: 200 });
      }
      expect(yield* flags({ distinct_id: "u" })).toEqual({
        status: 401,
        cacheControl: null,
        body: JSON.stringify({
          type: "authentication_error",
          code: "not_authenticated",
          detail:
            "No API token provided. Please include a valid API token in your request.",
          attr: null,
        }),
      });
      expect(yield* flags({ token: "", distinct_id: "u" })).toMatchObject({
        status: 401,
      });
      expect(yield* flags({ token: "phc_nobody", distinct_id: "u" })).toEqual({
        status: 401,
        cacheControl: null,
        body: JSON.stringify({
          type: "authentication_error",
          code: "authentication_failed",
          detail:
            "The provided API key is invalid or has expired. Please check your API key and try again.",
          attr: null,
        }),
      });
    }),
  );
});
