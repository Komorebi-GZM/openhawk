import { Duration, Effect } from "effect";
import { TestClock } from "effect/testing";

import { scriptedPg } from "../testing/scripted-pg.ts";
import { TOKEN_CACHE_LIMITS, makeTokenCache } from "./token-authority.ts";

const digest = "0".repeat(64);
export const row = (id: string, key = digest) => ({
  id,
  digest: key,
  settings: {},
  anonymizeIps: false,
});
export const layer = (run: (sql: string) => Effect.Effect<readonly object[]>) =>
  scriptedPg((sql) => run(sql));
const tick = (ms: number) => TestClock.adjust(Duration.millis(ms));
export const fixture = () => ({
  cache: Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS)),
  tick,
});
