import { Data } from "effect";

import { FoldFailed } from "./fold.ts";

export const CONFLICT = "fold_conflict";
export const PROBED = "fold_probed";

// https://developers.cloudflare.com/d1/observability/debug-d1/
const OUT_OF_TIME =
  /the query took longer than|exceeded (?:timeout|its CPU time limit)/u;

export class FoldConflict extends Data.TaggedError("FoldConflict")<{
  readonly cause: unknown;
}> {}

export class FoldProbed extends Data.TaggedError("FoldProbed") {}

const messagesOf = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return typeof error === "string" ? error : "";
  }
  return `${error.message}\n${messagesOf(error.cause)}`;
};

const stateOf = (message: string): string => {
  if (OUT_OF_TIME.test(message)) {
    return "57014";
  }
  if (/SQLITE_CONSTRAINT|constraint failed/u.test(message)) {
    return "23000";
  }
  return /SQLITE_(?:TOOBIG|MISMATCH)|too big/u.test(message)
    ? "22000"
    : "no SQLSTATE";
};

export const failureOf = (
  error: unknown,
): FoldConflict | FoldProbed | FoldFailed => {
  const message = messagesOf(error);
  if (message.includes(CONFLICT)) {
    return new FoldConflict({ cause: error });
  }
  if (message.includes(PROBED)) {
    return new FoldProbed();
  }
  return new FoldFailed({
    state: stateOf(message),
    message: message.trim(),
    cause: error,
  });
};
