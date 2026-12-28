import { PgClient } from "@effect/sql-pg";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect } from "effect";

import { adminLayer } from "./admin-database.ts";
import type { Sent } from "./app.ts";
import * as app from "./app.ts";
import { hashedKey } from "./keys.ts";
import { listed, ORG_ID } from "./users.ts";

export const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

interface Ask {
  readonly method?: Sent["method"];
  readonly key?: string;
  readonly user?: EveryAppUser;
  readonly body?: unknown;
}

export const ask = (path: string, init: Ask = {}) =>
  Effect.map(
    app.call(
      `/api${path}`,
      {
        method: init.method ?? "GET",
        headers: {
          ...(init.key === undefined
            ? {}
            : { authorization: `Bearer ${init.key}` }),
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      {
        database: adminLayer,
        ...(init.user === undefined ? {} : { user: init.user }),
        members: [listed("olive", "owner"), listed("mo", "member")],
      },
    ),
    ({ status, body }) => ({ status, body }),
  );

export const denied = (detail: string) => ({
  status: 403,
  body: {
    type: "authentication_error",
    code: "permission_denied",
    detail,
    attr: null,
  },
});

export const addKey = (secret: string, columns: string, values: string) =>
  Effect.gen(function* insert() {
    yield* query(
      `insert into api_keys (name, secret_hash, ${columns}) values ('k', '${yield* hashedKey(secret)}', ${values})`,
    );
  });

export const resetAccountKeys = Effect.gen(function* reset() {
  yield* query("truncate api_keys, projects restart identity cascade");
  yield* query(
    "insert into projects (token, name, settings) values ('phc_one', 'one', jsonb_build_object('session_recording_opt_in', true)), ('phc_two', 'two', jsonb_build_object('session_recording_opt_in', true))",
  );
  const org = `'${ORG_ID}', 'Acme'`;
  yield* addKey(
    "phx_mo",
    "owner_id, owner_email, org_id, org_name",
    `'mo', 'mo@example.com', ${org}`,
  );
  yield* addKey(
    "phx_mo_two",
    "owner_id, owner_email, org_id, org_name, scoped_teams",
    `'mo', 'mo@example.com', ${org}, '{2}'`,
  );
  yield* addKey(
    "phx_mo_one",
    "owner_id, owner_email, org_id, org_name, scoped_teams",
    `'mo', 'mo@example.com', ${org}, '{1}'`,
  );
  yield* addKey(
    "phx_mo_org",
    "owner_id, owner_email, org_id, org_name, scoped_organizations",
    `'mo', 'mo@example.com', ${org}, '{${ORG_ID}}'`,
  );
  yield* addKey(
    "phx_mo_elsewhere",
    "owner_id, owner_email, org_id, org_name, scoped_organizations",
    `'mo', 'mo@example.com', ${org}, '{other}'`,
  );
  yield* addKey(
    "phx_mo_gone_project",
    "owner_id, owner_email, org_id, org_name, scoped_teams",
    `'mo', 'mo@example.com', ${org}, '{99}'`,
  );
  yield* addKey(
    "phx_mo_ro",
    "owner_id, owner_email, org_id, org_name, scopes",
    `'mo', 'mo@example.com', ${org}, '{project:read}'`,
  );
  yield* addKey(
    "phx_gone",
    "owner_id, owner_email, org_id, org_name",
    `'gone', 'gone@example.com', ${org}`,
  );
}).pipe(Effect.provide(adminLayer));
