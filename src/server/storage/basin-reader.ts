import { Context, Data, Effect, Result } from "effect";

import type {
  IdentityBuild,
  IdentityState,
} from "../../identity-log/identity-log.ts";
import { LakeScope } from "../../lake-scope/lake-scope.ts";
import type { Fence } from "../../lake-scope/lake-scope.ts";
import type { EarlyRead } from "../hawkql/early-read.ts";
import { internal } from "../hawkql/errors.ts";
import type {
  PerReferenceScopes,
  ScopeName,
  ScopeRange,
} from "./basin-scope.ts";
import {
  SCOPED_TOO_LARGE,
  compareBytes,
  samePolicy,
  scopedIn,
  usesPersonKey,
} from "./basin-scope.ts";
import type { QueryFailure } from "./event-query.ts";
import { EventQuery } from "./event-query.ts";
import {
  changedPersonKeys,
  identityDelta,
  identityState,
  joinable,
  pinIdentityState,
  releasePin,
} from "./identity-log.ts";
import type { PersonKeyEntry } from "./person-identity.ts";

export {
  personKeySql,
  samePolicy,
  scopedEvents,
  usesPersonKey,
} from "./basin-scope.ts";

export class EventsUnavailable extends Data.TaggedError("EventsUnavailable")<{
  readonly detail: string;
  readonly cause?: unknown;
}> {}

class VisibilityChanged extends Data.TaggedError("VisibilityChanged") {}

export type LakeReadFailure =
  | QueryFailure
  | EventsUnavailable
  | VisibilityChanged;

const unavailable = (detail: string, cause?: unknown) =>
  new EventsUnavailable({ detail, cause });

const rerunOnce = <Value, Failure, Requirements>(
  read: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.retry(read, {
    times: 1,
    while: (error) => error instanceof VisibilityChanged,
  });

const ReadsTogether = Context.Reference<boolean>(
  "openhawk/storage/ReadsTogether",
  { defaultValue: () => false },
);

const INLINE_FENCE_LIMIT = 2000;
const fencesFor = (projectId: number) =>
  Effect.flatMap(LakeScope, (scope) =>
    scope.fences(projectId, INLINE_FENCE_LIMIT + 1),
  );

const policyFor = (projectId: number) =>
  Effect.flatMap(LakeScope, (scope) => scope.policy(projectId));

export const visibilityOf = (projectId: number) =>
  Effect.map(
    Effect.all([identityState(projectId), policyFor(projectId)], {
      concurrency: 2,
    }),
    ([state, policy]) => ({ erasures: state?.erasureEpoch ?? 0, policy }),
  );

type Visibility = Effect.Success<ReturnType<typeof visibilityOf>>;

export const sameVisibility = (before: Visibility, after: Visibility) =>
  before.erasures === after.erasures && samePolicy(before.policy, after.policy);

export const readTogether =
  (projectId: number) =>
  <Value, Failure, Requirements>(
    reads: Effect.Effect<Value, Failure, Requirements>,
  ) =>
    rerunOnce(
      Effect.gen(function* () {
        const before = yield* visibilityOf(projectId);
        const answer = yield* Effect.provideService(reads, ReadsTogether, true);
        return sameVisibility(before, yield* visibilityOf(projectId))
          ? answer
          : yield* new VisibilityChanged();
      }),
    );

interface IdentityLag {
  readonly stale: true;
  readonly published: number;
  readonly head: number;
  readonly pending: number;
}

interface ReadMode {
  readonly scope: ScopeName;
  readonly range: ScopeRange | undefined;
  readonly perReference: PerReferenceScopes | undefined;
  readonly early: EarlyRead | undefined;
  readonly maxBytes: number | undefined;
}

const readJoined = (
  projectId: number,
  query: string,
  state: IdentityState & { readonly build: IdentityBuild },
  { scope: name, range, perReference, early, maxBytes }: ReadMode,
) =>
  Effect.gen(function* () {
    const events = yield* EventQuery;
    const policy = yield* policyFor(projectId);
    const delta = yield* identityDelta(projectId, state.published);
    if (delta === null) {
      return yield* unavailable(
        "Too many erasure fences waiting for the Basin identity build",
      );
    }
    const named = usesPersonKey(query);
    const [base] = policy;
    const fences: Fence[] =
      base === undefined
        ? []
        : [
            base,
            ...delta.fences
              .toSorted((left, right) =>
                compareBytes(left.distinct_id, right.distinct_id),
              )
              .map((fence): Fence => ({
                distinct_id: fence.distinct_id,
                cutoff: fence.cutoff,
                floor: base.floor,
                days: base.days,
                expired: base.expired,
                incarnation: base.incarnation,
              })),
          ];
    const build =
      named || state.erasureEpoch > 0
        ? { ...state.build, hasErasures: state.erasureEpoch > 0 }
        : undefined;
    const scoped = (keys: readonly PersonKeyEntry[]) =>
      Effect.try({
        try: () =>
          scopedIn(events.engine)(name)(projectId, fences, query, {
            personKeys: named ? keys : undefined,
            build,
            range,
            perReference,
            early,
          }),
        catch: (cause) =>
          unavailable("Basin visibility check unavailable", cause),
      });
    let stale = named && delta.keys === undefined;
    let basis = yield* Effect.result(scoped(delta.keys ?? delta.erased));
    if (
      Result.isFailure(basis) &&
      named &&
      (delta.keys?.length ?? 0) > delta.erased.length
    ) {
      stale = true;
      basis = yield* Effect.result(scoped(delta.erased));
    }
    if (Result.isFailure(basis)) {
      return yield* basis.failure;
    }
    const data = yield* events.run(basis.success, maxBytes);
    const after = yield* identityState(projectId);
    if (
      !samePolicy(policy, yield* policyFor(projectId)) ||
      after?.erasureEpoch !== state.erasureEpoch
    ) {
      return yield* new VisibilityChanged();
    }
    if (!stale) {
      return data;
    }
    const identity: IdentityLag = {
      stale: true,
      published: state.published,
      head: state.head,
      pending: delta.pending,
    };
    yield* Effect.logWarning(
      "person_key served from a lagging identity build",
      {
        projectId,
        ...identity,
      },
    );
    return { ...data, identity };
  });

const readInline = (
  projectId: number,
  query: string,
  { scope, range, perReference, early, maxBytes }: ReadMode,
) =>
  Effect.gen(function* () {
    const events = yield* EventQuery;
    const before = yield* fencesFor(projectId);
    const truncated = before.length > INLINE_FENCE_LIMIT;
    const keysBefore = usesPersonKey(query)
      ? yield* changedPersonKeys(projectId)
      : undefined;
    if (keysBefore === null) {
      return yield* unavailable("Too many people to resolve person_key inline");
    }
    const basis = yield* Effect.try({
      try: () => {
        if (truncated) {
          throw internal(SCOPED_TOO_LARGE);
        }
        return scopedIn(events.engine)(scope)(projectId, before, query, {
          personKeys: keysBefore,
          range,
          perReference,
          early,
        });
      },
      catch: (cause) =>
        unavailable("Basin visibility check unavailable", cause),
    });
    const data = yield* events.run(basis, maxBytes);
    if (!samePolicy(before, yield* fencesFor(projectId))) {
      return yield* new VisibilityChanged();
    }
    return data;
  });

const readPinned = (projectId: number, query: string, mode: ReadMode) =>
  Effect.gen(function* () {
    const pinned = yield* pinIdentityState(projectId);
    if (pinned === undefined) {
      return yield* readInline(projectId, query, mode);
    }
    const { state } = pinned;
    return yield* Effect.gen(function* () {
      if (!joinable(state)) {
        return yield* readInline(projectId, query, mode);
      }
      return yield* readJoined(projectId, query, state, mode);
    }).pipe(
      Effect.ensuring(Effect.ignore(releasePin(projectId, pinned.pinId))),
    );
  });

export interface ReadOptions {
  readonly scope?: ScopeName | undefined;
  readonly range?: ScopeRange | undefined;
  readonly perReference?: PerReferenceScopes | undefined;
  readonly early?: EarlyRead | undefined;
  readonly maxBytes?: number | undefined;
}

const readOnce = (
  projectId: number,
  query: string,
  { scope = "events", range, perReference, early, maxBytes }: ReadOptions,
) =>
  Effect.gen(function* () {
    const state = yield* identityState(projectId);
    const mode: ReadMode = {
      scope,
      range,
      perReference,
      early,
      maxBytes,
    };
    if (joinable(state)) {
      return yield* readPinned(projectId, query, mode);
    }
    return yield* readInline(projectId, query, mode);
  });

export const readEvents = (
  projectId: number,
  query: string,
  options: ReadOptions = {},
) =>
  Effect.flatMap(ReadsTogether, (together) => {
    const read = readOnce(projectId, query, options);
    return together ? read : rerunOnce(read);
  });
