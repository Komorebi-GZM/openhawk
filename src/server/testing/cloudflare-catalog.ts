import { Deferred, Duration, Effect, Layer, Schema } from "effect";
import {
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import type { LakeResources } from "../../cloud/lake/lake.ts";
import { r2CatalogUpkeep } from "../../stacks/cloudflare/lake-upkeep.ts";
import type { FoldLag } from "../storage/fold-lag.ts";
import {
  EXPIRATION_GUARD,
  ensureLakeMaintenance,
} from "../storage/lake-maintenance.ts";

export const lake: LakeResources = {
  bucket: {
    get: () => Promise.resolve(null),
    head: () => Promise.resolve(null),
  },
  catalog: {
    accountId: "acct",
    bucket: "lake",
    warehouse: "acct_lake",
    catalogUri: "https://catalog.invalid",
    sqlUrl: "https://sql.invalid",
  },
  token: "basin-token",
};

const BASE =
  "https://api.cloudflare.com/client/v4/accounts/acct/basin-catalog/lake";

interface Compaction {
  state: string;
  target_size_mb?: string | undefined;
  next_eligible_at?: unknown;
  next_eligible_reason?: unknown;
}
interface Expiration {
  state: string;
  max_snapshot_age?: string | undefined;
  min_snapshots_to_keep?: number | undefined;
}
interface Config {
  compaction: Compaction;
  snapshot_expiration?: Expiration | undefined;
}

export const maintained = {
  compaction: { state: "enabled", target_size_mb: "128" },
  snapshot_expiration: {
    state: "enabled",
    max_snapshot_age: "7d",
    min_snapshots_to_keep: 1,
  },
};
export const off = { state: "disabled" };
export const identityMaintained = {
  compaction: off,
  snapshot_expiration: {
    state: "enabled",
    max_snapshot_age: "6h",
    min_snapshots_to_keep: 1,
  },
};

export interface Account {
  credential: string | undefined;
  catalog: Config;
  tables: Map<string, Config>;
  refuse: Set<string>;
  writes: number;
  stalled: boolean;
  stall: Set<string>;
  pause: Map<
    string,
    {
      readonly arrived: Deferred.Deferred<true>;
      readonly resume: Deferred.Deferred<true>;
    }
  >;
  eventsExpiration: (string | undefined)[];
}

export const cloudDefaults = (): Account => ({
  credential: undefined,
  catalog: {
    compaction: { state: "enabled", target_size_mb: "128" },
    snapshot_expiration: {
      state: "disabled",
      max_snapshot_age: "7d",
      min_snapshots_to_keep: 100,
    },
  },
  tables: new Map([
    [
      "openhawk.events_v1",
      { compaction: { state: "enabled", target_size_mb: "128" } },
    ],
    [
      "identity.identity_state",
      { compaction: { state: "enabled", target_size_mb: "128" } },
    ],
  ]),
  refuse: new Set(),
  writes: 0,
  stalled: false,
  stall: new Set(),
  pause: new Map(),
  eventsExpiration: [],
});

const Update = Schema.Struct({
  token: Schema.optional(Schema.String),
  compaction: Schema.optional(
    Schema.Struct({
      state: Schema.String,
      target_size_mb: Schema.optional(Schema.String),
    }),
  ),
  snapshot_expiration: Schema.optional(
    Schema.Struct({
      state: Schema.String,
      max_snapshot_age: Schema.optional(Schema.String),
      min_snapshots_to_keep: Schema.optional(Schema.Number),
    }),
  ),
});
const decodeUpdate = Schema.decodeUnknownSync(Update);

const failure = (status: number, code: number, message: string) =>
  [
    status,
    { success: false, result: null, errors: [{ code, message }] },
  ] as const;

export const merge = (
  config: Config,
  update: Pick<typeof Update.Type, "compaction" | "snapshot_expiration">,
): Config => ({
  compaction: { ...config.compaction, ...update.compaction },
  snapshot_expiration:
    update.snapshot_expiration === undefined
      ? config.snapshot_expiration
      : { ...config.snapshot_expiration, ...update.snapshot_expiration },
});

const turnedOn = (
  before: { state: string } | undefined,
  after: { state: string } | undefined,
) => before?.state !== "enabled" && after?.state === "enabled";

const answer = (
  account: Account,
  method: string,
  path: string,
  auth: string | undefined,
  update: typeof Update.Type,
): readonly [number, unknown] => {
  if (auth !== "Bearer basin-token") {
    return failure(403, 10_000, "Authentication error");
  }
  if (account.refuse.has(`${method} ${path}`)) {
    return failure(500, 10_001, `Refused ${JSON.stringify(update)}`);
  }
  if (path === "/credential" && method === "POST") {
    account.writes += 1;
    account.credential = update.token;
    return [200, { success: true, result: {} }];
  }
  if (path === "/maintenance-configs") {
    if (method === "GET") {
      return [
        200,
        {
          success: true,
          result: {
            maintenance_config: account.catalog,
            credential_status:
              account.credential === undefined ? "absent" : "present",
          },
        },
      ];
    }
    if (
      account.credential === undefined &&
      (update.compaction?.state === "enabled" ||
        update.snapshot_expiration?.state === "enabled")
    ) {
      return failure(400, 40_011, "A credential is not present");
    }
    account.writes += 1;
    const before = account.catalog;
    account.catalog = merge(before, update);
    for (const [name, table] of account.tables) {
      account.tables.set(name, {
        compaction: turnedOn(before.compaction, account.catalog.compaction)
          ? { ...table.compaction, state: "enabled" }
          : table.compaction,
        snapshot_expiration: turnedOn(
          before.snapshot_expiration,
          account.catalog.snapshot_expiration,
        )
          ? { ...table.snapshot_expiration, state: "enabled" }
          : table.snapshot_expiration,
      });
    }
    return [200, { success: true, result: account.catalog }];
  }
  const table =
    /^\/namespaces\/(?<namespace>\w+)\/tables\/(?<table>\w+)\/maintenance-configs$/u.exec(
      path,
    );
  const name =
    table === null
      ? ""
      : `${table.groups?.["namespace"]}.${table.groups?.["table"]}`;
  const config = account.tables.get(name);
  if (config === undefined) {
    return failure(404, 40_404, "Table not found");
  }
  if (method === "GET") {
    return [200, { success: true, result: { maintenance_config: config } }];
  }
  if (
    update.compaction?.state === "enabled" &&
    account.catalog.compaction.state !== "enabled"
  ) {
    return failure(400, 40_012, "Cannot enable table compaction");
  }
  if (
    update.snapshot_expiration?.state === "enabled" &&
    account.catalog.snapshot_expiration?.state !== "enabled"
  ) {
    return failure(400, 40_013, "Cannot enable table snapshot expiration");
  }
  account.writes += 1;
  account.tables.set(name, merge(config, update));
  return [200, { success: true, result: account.tables.get(name) }];
};

export const cloudflare = (account: Account) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const route = `${request.method} ${request.url.slice(BASE.length)}`;
      const paused = account.pause.get(route);
      account.pause.delete(route);
      const gate =
        paused === undefined
          ? Effect.void
          : Effect.andThen(
              Deferred.succeed(paused.arrived, true),
              Deferred.await(paused.resume),
            );
      return account.stalled || account.stall.has(route)
        ? Effect.never
        : Effect.andThen(
            gate,
            Effect.sync(() => {
              const update = decodeUpdate(
                request.body instanceof HttpBody.Uint8Array
                  ? JSON.parse(new TextDecoder().decode(request.body.body))
                  : {},
              );
              const [status, json] = request.url.startsWith(`${BASE}/`)
                ? answer(
                    account,
                    request.method,
                    request.url.slice(BASE.length),
                    request.headers["authorization"],
                    update,
                  )
                : failure(404, 7003, "No route for that URI");
              const expiration =
                account.tables.get("openhawk.events_v1")?.snapshot_expiration
                  ?.state;
              if (account.eventsExpiration.at(-1) !== expiration) {
                account.eventsExpiration.push(expiration);
              }
              return HttpClientResponse.fromWeb(
                request,
                Response.json(json, { status }),
              );
            }),
          );
    }),
  );

export const behind = (hours: number, inLane = 0): FoldLag => ({
  kind: "read",
  oldestUnfolded: Duration.hours(hours),
  oldestInLane: Duration.hours(inLane),
});
export const caughtUp = behind(0.02);
export const maintain = (account: Account, lag: FoldLag = caughtUp) =>
  Effect.flatMap(r2CatalogUpkeep(lake), (upkeep) =>
    ensureLakeMaintenance(upkeep, lag, EXPIRATION_GUARD),
  ).pipe(Effect.provide(cloudflare(account)));

export const turnCatalogExpirationOn = (account: Account) =>
  Effect.provide(
    HttpClient.execute(
      HttpClientRequest.post(`${BASE}/maintenance-configs`).pipe(
        HttpClientRequest.setHeader("authorization", "Bearer basin-token"),
        HttpClientRequest.bodyJsonUnsafe({
          snapshot_expiration: { state: "enabled" },
        }),
      ),
    ),
    cloudflare(account),
  );

export const identityOf = (account: Account) =>
  account.tables.get("identity.identity_state");
export const eventsOf = (account: Account) =>
  account.tables.get("openhawk.events_v1");
