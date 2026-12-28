import { PgClient } from "@effect/sql-pg";
import { beforeEach, expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { tokenDigest } from "../ingest/project-tokens.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "../testing/admin-database.ts";
import * as app from "../testing/app.ts";
import { hashedKey } from "../testing/keys.ts";
import { freshTokens } from "../testing/token-cache.ts";
import { listed, ORG_ID } from "../testing/users.ts";

const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

const isolate = () => {
  const tokens = freshTokens();
  const send = (path: string, init: app.Sent = {}) =>
    Effect.map(
      app.call(path, init, {
        database: adminLayer,
        tokens,
        members: [listed("olive", "owner")],
      }),
      ({ status, body }) => ({ status, body }),
    );
  const patch = (body: unknown) =>
    send("/api/projects/2/", {
      method: "PATCH",
      headers: { authorization: "Bearer phx_owner" },
      body: JSON.stringify(body),
    });
  const cached = (token: string) =>
    Effect.flatMap(
      tokenDigest(token).pipe(Effect.provide(WebCryptoLayer)),
      (digest) => tokens.read(adminLayer, digest),
    );
  return { send, patch, cached };
};

beforeEach(() =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate api_keys, group_type_mappings, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name) values ('phc_one', 'one'), ('phc_two', 'two')",
    );
    yield* query(
      `insert into api_keys (name, secret_hash, owner_id, org_id) values ('k', '${yield* hashedKey("phx_owner")}', 'olive', '${ORG_ID}')`,
    );
  }).pipe(Effect.provide(adminLayer)),
);

layer(Layer.merge(adminLayer, app.testApp), { excludeTestServices: true })(
  "project changes made through the API in one isolate",
  (it) => {
    it.effect(
      "take a new api_token at once even when the isolate just found it unknown",
      () =>
        Effect.gen(function* () {
          const worker = isolate();
          expect(yield* worker.cached("phc_new")).toBeNull();
          expect((yield* worker.patch({ api_token: "phc_new" })).status).toBe(
            200,
          );
          expect((yield* worker.cached("phc_new"))?.id).toBe(2);
          expect(yield* worker.cached("phc_two")).toBeNull();
        }),
    );
  },
);
