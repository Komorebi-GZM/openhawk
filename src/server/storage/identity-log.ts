import { Effect } from "effect";

import { meteredLakeJob } from "../../cloud/lake/lake-sql.ts";
import {
  INLINE_THRESHOLD,
  IdentityLog,
} from "../../identity-log/identity-log.ts";
import type {
  AliasRow,
  IdentityBuild,
  IdentityState,
} from "../../identity-log/identity-log.ts";
import { distinctIdKey } from "../../persons/person-key.ts";
import { newUuid } from "../lib/ids.ts";
import type { EventQuery } from "./event-query.ts";
import type { PersonKeyEntry } from "./person-identity.ts";
import {
  PERSON_KEY_LIMIT,
  entryOf,
  personKeyEntries,
} from "./person-identity.ts";

export const DELTA_KEY_LIMIT = PERSON_KEY_LIMIT;
export const DELTA_FENCE_LIMIT = 1999;

export const identityState = (projectId: number) =>
  Effect.flatMap(IdentityLog, (log) => log.state(projectId));

export const joinable = (
  state: IdentityState | undefined,
): state is IdentityState & { readonly build: IdentityBuild } =>
  state?.build !== undefined && state.outbox > INLINE_THRESHOLD;

export interface AliasState {
  readonly distinctId: string;
  readonly entry: PersonKeyEntry | null;
  readonly cutoff: string | null;
}

const aliasStateOf = (projectId: number, { cutoff, ...row }: AliasRow) =>
  Effect.gen(function* () {
    const overridden =
      (row.key !== null && row.key !== distinctIdKey(row.distinctId)) ||
      row.generation > 0;
    const state: AliasState = {
      distinctId: row.distinctId,
      entry: overridden ? yield* entryOf(projectId, row) : null,
      cutoff,
    };
    return state;
  });

const aliasStatesOf = (projectId: number, rows: readonly AliasRow[]) =>
  Effect.forEach(rows, (row) => aliasStateOf(projectId, row));

export const aliasStates = (projectId: number, ids: readonly string[]) =>
  Effect.flatMap(IdentityLog, (log) =>
    Effect.flatMap(log.aliases(projectId, ids), (rows) =>
      aliasStatesOf(projectId, rows),
    ),
  );

const keyOf = (state: AliasState): PersonKeyEntry =>
  state.entry ?? {
    distinctId: state.distinctId,
    key: distinctIdKey(state.distinctId),
    retired: [],
  };

interface IdentityDelta {
  readonly keys: readonly PersonKeyEntry[] | undefined;
  readonly erased: readonly PersonKeyEntry[];
  readonly fences: readonly { distinct_id: string; cutoff: string }[];
  readonly pending: number;
}

export const identityDelta = (projectId: number, published: number) =>
  Effect.gen(function* readIdentityDelta() {
    const found = yield* (yield* IdentityLog).delta(projectId, published, {
      keys: DELTA_KEY_LIMIT,
      fences: DELTA_FENCE_LIMIT,
    });
    if (found.kind === "tooLarge") {
      return null;
    }
    if (found.kind === "aliases") {
      const states = yield* aliasStatesOf(projectId, found.changed);
      const keys = states.map((state) => keyOf(state));
      const delta: IdentityDelta = {
        keys,
        erased: keys.filter((entry) => entry.retired.length > 0),
        fences: states.flatMap((state) =>
          state.cutoff === null
            ? []
            : [{ distinct_id: state.distinctId, cutoff: state.cutoff }],
        ),
        pending: states.length,
      };
      return delta;
    }
    const erased = yield* aliasStatesOf(projectId, found.erased);
    const delta: IdentityDelta = {
      keys: undefined,
      erased: erased.map((state) => keyOf(state)),
      fences: found.fences,
      pending: found.pending,
    };
    return delta;
  });

export const changedPersonKeys = (projectId: number) =>
  Effect.gen(function* () {
    const keys = (yield* identityDelta(projectId, 0))?.keys;
    return keys === undefined
      ? yield* personKeyEntries(projectId)
      : keys.filter(
          ({ distinctId, key, retired }) =>
            key !== distinctIdKey(distinctId) || retired.length > 0,
        );
  });

export type LakeSeqQuery = (
  queryOf: (builds: string) => string,
) => Effect.Effect<readonly Readonly<Record<string, unknown>>[], unknown>;

export const lakeSeqQuery =
  ({ engine, run }: EventQuery["Service"]): LakeSeqQuery =>
  (queryOf) =>
    run(queryOf(engine.tables.identityBuilds)).pipe(
      Effect.map((result) => result.rows),
      meteredLakeJob("identity_verify"),
    );

const READ_PIN_MS = 2 * 60 * 1000;

export const pinIdentityState = (projectId: number) =>
  Effect.gen(function* pin() {
    const pinId = yield* newUuid;
    const state = yield* (yield* IdentityLog).pin(
      projectId,
      pinId,
      READ_PIN_MS,
    );
    return state === undefined ? undefined : { pinId, state };
  });

export const releasePin = (projectId: number, pinId: string) =>
  Effect.flatMap(IdentityLog, (log) => log.release(projectId, pinId));
