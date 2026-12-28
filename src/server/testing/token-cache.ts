import { Effect } from "effect";

import {
  makeTokenCache,
  TOKEN_CACHE_LIMITS,
} from "../ingest/token-authority.ts";

export const freshTokens = () =>
  Effect.runSync(makeTokenCache(TOKEN_CACHE_LIMITS));
