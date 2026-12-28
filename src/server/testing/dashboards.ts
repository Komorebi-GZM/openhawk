import { PgClient } from "@effect/sql-pg";
import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect } from "effect";

import { provisionDashboard } from "../../dashboards/layer-pg-provision.ts";
import { defaultStarters } from "../api/default-dashboard.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import { adminLayer } from "./admin-database.ts";
import type { Sent } from "./app.ts";
import * as app from "./app.ts";
import { hashedKey } from "./keys.ts";
import { listed, signedIn } from "./users.ts";

export const query = <Row extends object>(text: string) =>
  Effect.flatMap(PgClient.PgClient, (sql) => sql.unsafe<Row>(text));

export const OWNER_KEY = "phx_dashboards_owner";
export const LEFT_KEY = "phx_dashboards_left";
export const OTHER_PROJECT_KEY = "phx_dashboards_other";
export const READ_KEY = "phx_dashboards_read";
export const PERSONS_KEY = "phx_dashboards_persons";
export const INSIGHT_WRITE_KEY = "phx_dashboards_insight_write";
export const DASHBOARD_WRITE_KEY = "phx_dashboards_dashboard_write";
export interface Ask {
  readonly method?: Sent["method"];
  readonly key?: string;
  readonly user?: EveryAppUser;
  readonly body?: unknown;
  readonly project?: number;
}

export const asked = (path: string, init: Ask) => ({
  path: `/api/projects/${init.project ?? 1}/${path}`,
  sent: {
    method: init.method ?? "GET",
    headers:
      init.key === undefined ? {} : { authorization: `Bearer ${init.key}` },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  },
  resources: {
    user:
      init.key === undefined
        ? (init.user ?? signedIn("alice", "member"))
        : null,
    members: [listed("alice", "member"), listed("olive", "owner")],
  },
});

export const ask = (path: string, init: Ask = {}) => {
  const request = asked(path, init);
  return Effect.map(
    app.call(request.path, request.sent, {
      ...request.resources,
      database: adminLayer,
    }),
    ({ status, body }) => ({ status, body }),
  );
};

const provisionDefaults = (projectId: number) =>
  Effect.flatMap(PgClient.PgClient, (sql) =>
    Effect.flatMap(defaultStarters, (starters) =>
      sql.withTransaction(provisionDashboard(sql)(projectId, starters)),
    ),
  ).pipe(Effect.provide(WebCryptoLayer));

export const resetDashboards = () =>
  Effect.gen(function* reset() {
    yield* query(
      "truncate basin_cursor, basin_lanes, basin_erasure, basin_retention, api_keys, projects restart identity cascade",
    );
    yield* query(
      "insert into projects (token, name, settings) values ('phc_one', 'one', jsonb_build_object('session_recording_opt_in', true)), ('phc_two', 'two', jsonb_build_object('session_recording_opt_in', true))",
    );
    yield* query(`insert into api_keys (owner_id, scopes, name, secret_hash) values
      ('olive', '{*}', 'owner', '${yield* hashedKey(OWNER_KEY)}'),
      ('gone', '{*}', 'left', '${yield* hashedKey(LEFT_KEY)}'),
      ('olive', '{dashboard:read,insight:read}', 'read', '${yield* hashedKey(READ_KEY)}'),
      ('olive', '{person:read,person:write}', 'persons', '${yield* hashedKey(PERSONS_KEY)}'),
      ('olive', '{insight:write}', 'insight write', '${yield* hashedKey(INSIGHT_WRITE_KEY)}'),
      ('olive', '{dashboard:write}', 'dashboard write', '${yield* hashedKey(DASHBOARD_WRITE_KEY)}')`);
    yield* query(`insert into api_keys (owner_id, scoped_teams, name, secret_hash) values
      ('olive', ARRAY[2], 'two', '${yield* hashedKey(OTHER_PROJECT_KEY)}')`);
    yield* provisionDefaults(1);
    yield* provisionDefaults(2);
  }).pipe(Effect.provide(adminLayer));
