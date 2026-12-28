import { Context, Effect, Layer } from "effect";

import type { DatabaseLayer } from "../../db/database.ts";
import { Projects as ProjectStore } from "../../projects/projects.ts";
import type { TokenRow } from "../../projects/projects.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import { timedAuthority } from "../ingest/lookup-budget.ts";
import { tokenDigest } from "../ingest/project-tokens.ts";
import { recordsSessions } from "../ingest/remote-config.ts";
import {
  lastKnownWhenUnreachable,
  TokenCache,
} from "../ingest/token-authority.ts";
import { requestedSessions, snapshotSessions } from "./stream-replay.ts";

const digestsOf = (tokens: readonly string[]) =>
  Effect.map(
    Effect.forEach(tokens, (token) =>
      Effect.map(tokenDigest(token), (digest) => [digest, token] as const),
    ),
    (pairs) => new Map(pairs),
  );

const lookupProjects = (
  projects: ProjectStore["Service"],
  tokens: readonly string[],
  replay: readonly IngestEvent[],
) =>
  Effect.gen(function* lookUp() {
    const byDigest = yield* digestsOf(tokens);
    const requested = requestedSessions(byDigest, replay);
    const rows = yield* projects.forCapture([...byDigest.keys()], requested);
    const found = rows.flatMap((row) => {
      const token = byDigest.get(row.digest);
      return token === undefined ? [] : [{ ...row, token }];
    });
    return {
      erased: new Map(found.map((row) => [row.id, new Set(row.erased)])),
      ids: new Map(found.map((row) => [row.token, row.id])),
      anonymizing: new Set(
        found.filter((row) => row.anonymizeIps).map((row) => row.token),
      ),
      recording: new Set(
        found
          .filter((row) =>
            recordsSessions(
              row.recordingSet
                ? { session_recording_opt_in: row.recordingOptIn }
                : {},
            ),
          )
          .map((row) => row.token),
      ),
    };
  });

export type Projects = {
  erased?: ReadonlyMap<number, ReadonlySet<string>>;
  ids: ReadonlyMap<string, number>;
  recording: ReadonlySet<string>;
  anonymizing: ReadonlySet<string>;
};

const singleProject = (token: string, row: TokenRow | null): Projects => ({
  ids: row ? new Map([[token, row.id]]) : new Map<string, number>(),
  anonymizing: new Set(row?.anonymizeIps === true ? [token] : []),
  recording: new Set<string>(),
});

const singleToken = (incoming: readonly IngestEvent[], replay: boolean) => {
  const tokens = [...new Set(incoming.map((item) => item.token))];
  return tokens.length === 1 && !replay ? tokens[0] : undefined;
};

export const lastKnownProjects =
  (incoming: readonly IngestEvent[], replay: boolean) =>
  <Failure>(error: Failure) => {
    const single = singleToken(incoming, replay);
    return single === undefined
      ? Effect.fail(error)
      : Effect.map(
          Effect.flatMap(tokenDigest(single), (digest) =>
            lastKnownWhenUnreachable(digest)(error),
          ),
          (row) => ({
            ...singleProject(single, row),
            anonymizing: new Set([single]),
          }),
        );
  };

export const captureProjects = (
  database: DatabaseLayer,
  incoming: readonly IngestEvent[],
  replay: boolean,
) => {
  const tokens = [...new Set(incoming.map((item) => item.token))];
  const single = singleToken(incoming, replay);
  const recordingToken = tokens.length === 1 && replay ? tokens[0] : undefined;
  if (recordingToken !== undefined) {
    return Effect.gen(function* () {
      const authority = yield* TokenCache;
      const { row, erased } = yield* authority.readRecording(
        database,
        yield* tokenDigest(recordingToken),
        snapshotSessions(incoming),
      );
      return {
        ids: row
          ? new Map([[recordingToken, row.id]])
          : new Map<string, number>(),
        anonymizing: new Set(
          row?.anonymizeIps === true ? [recordingToken] : [],
        ),
        recording: new Set(
          row && recordsSessions(row.settings) ? [recordingToken] : [],
        ),
        erased: row
          ? new Map([[row.id, erased]])
          : new Map<number, ReadonlySet<string>>(),
      };
    });
  }
  return single === undefined
    ? timedAuthority(
        Effect.scoped(
          Effect.flatMap(Layer.build(database), (context) =>
            lookupProjects(
              Context.get(context, ProjectStore),
              tokens,
              replay ? incoming : [],
            ),
          ),
        ),
      )
    : Effect.gen(function* () {
        const authority = yield* TokenCache;
        const row = yield* authority.read(database, yield* tokenDigest(single));
        return singleProject(single, row);
      });
};
