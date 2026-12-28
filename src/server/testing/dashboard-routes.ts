import { Effect, Schema } from "effect";

import { defaultStarters } from "../api/default-dashboard.ts";
import { WebCryptoLayer } from "../lib/crypto.ts";
import {
  asked,
  DASHBOARD_WRITE_KEY,
  INSIGHT_WRITE_KEY,
  LEFT_KEY,
  OTHER_PROJECT_KEY,
  OWNER_KEY,
  PERSONS_KEY,
  READ_KEY,
} from "./dashboards.ts";
import type { Ask } from "./dashboards.ts";
import { call } from "./databases.ts";
import { addKey } from "./keys.ts";
import { addProject } from "./projects.ts";

export const ask = (path: string, init: Ask = {}) => {
  const request = asked(path, init);
  return Effect.map(
    call(request.path, request.sent, request.resources),
    ({ status, body }) => ({ status, body }),
  );
};

const Tile = Schema.Struct({
  id: Schema.Finite,
  layouts: Schema.Unknown,
  insight: Schema.Struct({
    id: Schema.Finite,
    name: Schema.NullOr(Schema.String),
    query: Schema.Unknown,
  }),
});
const Dashboard = Schema.Struct({
  id: Schema.Finite,
  name: Schema.String,
  creation_mode: Schema.String,
  tiles: Schema.Array(Tile),
});
const DashboardList = Schema.Struct({
  count: Schema.Finite,
  results: Schema.Array(Schema.Struct({ id: Schema.Finite })),
});
const Insight = Schema.Struct({
  id: Schema.Finite,
  short_id: Schema.String,
  name: Schema.NullOr(Schema.String),
  dashboards: Schema.Array(Schema.Finite),
  created_by: Schema.NullOr(
    Schema.Struct({ email: Schema.NullOr(Schema.String) }),
  ),
});

const decodeList = Schema.decodeUnknownSync(DashboardList);
export const decodeDashboard = Schema.decodeUnknownSync(Dashboard);
export const decodeInsight = Schema.decodeUnknownSync(Insight);

export const panel = (sql: string) => ({
  kind: "DataVisualizationNode",
  source: { kind: "HawkQLQuery", query: sql },
  display: "BoldNumber",
  chartSettings: { yAxis: [{ column: "n" }] },
});

export const theDashboard = Effect.gen(function* theDashboard() {
  const list = decodeList((yield* ask("dashboards/")).body);
  const first = list.results.at(0);
  if (first === undefined) {
    return yield* Effect.die(new Error("no dashboard"));
  }
  return decodeDashboard((yield* ask(`dashboards/${first.id}/`)).body);
});

export const seedDashboards = Effect.gen(function* () {
  const starters = yield* defaultStarters;
  yield* addProject("phc_one", { starters });
  yield* addProject("phc_two", { starters });
  const olive = { ownerId: "olive" };
  yield* addKey(OWNER_KEY, olive);
  yield* addKey(LEFT_KEY, { ownerId: "gone" });
  yield* addKey(READ_KEY, {
    ...olive,
    scopes: ["dashboard:read", "insight:read"],
  });
  yield* addKey(PERSONS_KEY, {
    ...olive,
    scopes: ["person:read", "person:write"],
  });
  yield* addKey(INSIGHT_WRITE_KEY, { ...olive, scopes: ["insight:write"] });
  yield* addKey(DASHBOARD_WRITE_KEY, { ...olive, scopes: ["dashboard:write"] });
  yield* addKey(OTHER_PROJECT_KEY, { ...olive, scopedTeams: [2] });
}).pipe(Effect.provide(WebCryptoLayer));
