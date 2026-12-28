import { Effect, Option, Result } from "effect";
import { Digest } from "effect/crypto";

import type { TokenRow } from "../../projects/projects.ts";
import { Database } from "../http/request-services.ts";
import { PipelineError } from "./event-sink.ts";
import { retryLookupTimeout } from "./lookup-budget.ts";
import { lastKnownWhenUnreachable, TokenCache } from "./token-authority.ts";

export const tokenDigest = (token: string) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(token)),
  );

export type StoredSettings = Readonly<Record<string, unknown>>;

const withoutRecording = (row: TokenRow): TokenRow => ({
  ...row,
  settings: { ...row.settings, session_recording_opt_in: false },
});

export const projectSettings = Effect.fnUntraced(function* projectSettings(
  token: string,
) {
  const database = yield* Database;
  if (Result.isFailure(database)) {
    return yield* new PipelineError({ status: 503 });
  }
  const digest = yield* tokenDigest(token);
  const tokens = yield* TokenCache;
  const row = yield* tokens.read(database.success, digest).pipe(
    Effect.catch((error) =>
      Effect.map(lastKnownWhenUnreachable(digest)(error), withoutRecording),
    ),
    retryLookupTimeout,
  );
  return row === null
    ? Option.none<StoredSettings>()
    : Option.some<StoredSettings>(row.settings);
});

export const forgetToken = (token: string) =>
  Effect.gen(function* () {
    const tokens = yield* TokenCache;
    yield* tokens.forget(yield* tokenDigest(token));
  });
