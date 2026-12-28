import type { IngestEvent } from "../ingest/envelope.ts";
import { WarningThrottle, warnThrottled } from "./warning-throttle.ts";

const UNKNOWN_TOKEN_PREFIX_LENGTH = 8;

export const tokenPrefix = (token: string): string =>
  token.slice(
    0,
    Math.min(UNKNOWN_TOKEN_PREFIX_LENGTH, Math.floor(token.length / 2)),
  );

const isolateThrottle = new WarningThrottle<string>();

export const warnUnknownTokens = (
  events: readonly Pick<IngestEvent, "token">[],
  known: ReadonlyMap<string, number>,
  throttle = isolateThrottle,
) =>
  warnThrottled(
    events.flatMap(({ token }) =>
      known.has(token) ? [] : [tokenPrefix(token)],
    ),
    throttle,
    (prefix, count) => ({ event: "unknown_token", prefix, count }),
  );
