import { Clock, Effect, Fiber, Option, Result } from "effect";

import type { UploadedSet, Wanted } from "../../symbol-sets/symbol-sets.ts";
import {
  LATE,
  MAX_FRAMES_PER_BATCH,
  TOO_MANY_FRAMES,
  UNREADABLE,
} from "../errors/refused-for-now.ts";
import {
  MAX_SYMBOL_DATA_BYTES,
  readSourceAndMap,
} from "../errors/symbol-data.ts";
import type { StoredIndex } from "../errors/symbol-index.ts";
import { buildIndex, loadIndex } from "../errors/symbol-index.ts";
import type { ChunkLookup } from "../errors/symbolicate.ts";
import {
  chunkIdsOf,
  shortChunkId,
  symbolicate,
} from "../errors/symbolicate.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import type { ProjectIds } from "./rows.ts";
import type {
  Loaded,
  SymbolCaches,
  SymbolIndexCache,
} from "./symbol-caches.ts";
import {
  bindIndexText,
  fromStored,
  invalidMapMessage,
  unbind,
} from "./symbol-index-marker.ts";
import type { Reads } from "./symbol-read-ahead.ts";
import {
  groupsOf,
  LOADS_AT_ONCE,
  MAX_BYTES_AT_ONCE,
  plansOf,
  readAhead,
} from "./symbol-read-ahead.ts";
import type { SymbolStore } from "./symbol-store.ts";
import { indexKey } from "./symbol-store.ts";

export { makeSymbolCaches } from "./symbol-caches.ts";
export type { SymbolCaches } from "./symbol-caches.ts";
export { bindIndexText } from "./symbol-index-marker.ts";

type Store = SymbolStore["Service"];

export interface SymbolicatorService {
  readonly resolve: (
    batch: readonly IngestEvent[],
    projectIds: ProjectIds,
    onCaptureTimeout?: () => void,
    started?: number,
  ) => Effect.Effect<readonly IngestEvent[]>;
}

const MAX_SYMBOL_SETS_PER_BATCH = 8;
const MAX_LOOKUPS_PER_BATCH = 64;
const MAX_DECODED_BYTES_PER_BATCH = 64 * 1024 * 1024;
const SYMBOLICATION_BUDGET_MS = 5000;
const MIN_SYMBOLICATION_MS = 500;
const MAX_CHUNK_ID_LENGTH = 200;
const OVER_MEMORY_BUDGET =
  "This batch reached its symbol memory budget before this set";
const TOO_MANY_SETS = `A batch resolves at most ${MAX_SYMBOL_SETS_PER_BATCH} symbol sets`;
const FAILED = "Symbolication failed";

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface Built {
  readonly text: string;
  readonly loaded: Loaded;
}

const failed = (failure: string): Built => ({
  text: JSON.stringify({ version: 1, failure }),
  loaded: failure,
});

const build = (set: UploadedSet, bytes: Option.Option<Uint8Array>) =>
  Effect.gen(function* buildFromBytes() {
    if (Option.isNone(bytes)) {
      return failed("The uploaded symbol set is missing");
    }
    const { value } = bytes;
    if (set.contentLength !== null && value.length !== set.contentLength) {
      return failed(
        `The uploaded symbol set is ${value.length} bytes, but ${set.contentLength} were declared`,
      );
    }
    return yield* Effect.try({
      try: (): Built => {
        const stored: StoredIndex = buildIndex(
          Result.getOrThrow(readSourceAndMap(value)),
        );
        return { text: JSON.stringify(stored), loaded: loadIndex(stored) };
      },
      catch: messageOf,
    }).pipe(
      Effect.catch((error) => Effect.succeed(failed(invalidMapMessage(error)))),
    );
  });

const tooLarge = (size: Option.Option<number>): boolean =>
  Option.isSome(size) && size.value > MAX_SYMBOL_DATA_BYTES;

const cacheKeyOf = (set: UploadedSet): string =>
  `${set.storageKey}\n${set.contentHash}`;

interface Loader {
  readonly store: Reads & Pick<Store, "put">;
  readonly cache: SymbolIndexCache;
  readonly later: Effect.Effect<void>[];
}

const buildAndStore = ({ store, cache, later }: Loader, set: UploadedSet) =>
  Effect.gen(function* buildSymbolIndex() {
    const key = set.storageKey;
    const large = tooLarge(yield* store.size(key));
    const bytes = large ? Option.none<Uint8Array>() : yield* store.bytes(key);
    const meanwhile = cache.get(cacheKeyOf(set));
    if (meanwhile !== undefined) {
      return meanwhile;
    }
    const built = large
      ? failed(`The symbol set is larger than ${MAX_SYMBOL_DATA_BYTES} bytes`)
      : yield* build(set, bytes);
    cache.remember(cacheKeyOf(set), built.loaded);
    const save = store
      .put(indexKey(key), bindIndexText(set.contentHash, built.text))
      .pipe(
        Effect.catchTag("SymbolStoreError", (error) =>
          Effect.logWarning("symbol index not saved", error.cause),
        ),
      );
    if (built.text.length > MAX_BYTES_AT_ONCE / LOADS_AT_ONCE) {
      yield* save;
    } else {
      later.push(save);
    }
    return built.loaded;
  }).pipe(Effect.uninterruptible);

const load = (loader: Loader, set: UploadedSet) =>
  Effect.gen(function* loadSymbolIndex() {
    const { store, cache } = loader;
    const cached = cache.get(cacheKeyOf(set));
    if (cached !== undefined) {
      return cached;
    }
    const stored = fromStored(
      Option.flatMap(yield* store.bytes(indexKey(set.storageKey)), (bytes) =>
        unbind(set.contentHash, new TextDecoder().decode(bytes)),
      ),
    );
    if (Option.isSome(stored)) {
      return cache.remember(cacheKeyOf(set), stored.value);
    }
    return yield* buildAndStore(loader, set);
  }).pipe(
    Effect.catchTag("SymbolStoreError", (error) =>
      Effect.logWarning("symbol set unavailable", error.cause).pipe(
        Effect.as<Loaded>(UNREADABLE),
      ),
    ),
  );

const lookupKey = (wanted: Wanted): string =>
  `${wanted.project_id}\n${wanted.ref}`;

const wantedOf = (
  batch: readonly IngestEvent[],
  projectIds: ProjectIds,
): Wanted[] => {
  const wanted = new Map<string, Wanted>();
  for (const event of batch) {
    const projectId = projectIds.get(event.token);
    if (event.event !== "$exception" || projectId === undefined) {
      continue;
    }
    for (const ref of chunkIdsOf(event.properties)) {
      const item = { project_id: projectId, ref };
      wanted.set(lookupKey(item), item);
    }
  }
  return [...wanted.values()];
};

const resolveWith = (
  batch: readonly IngestEvent[],
  projectIds: ProjectIds,
  lookupFor: (projectId: number) => ChunkLookup,
): IngestEvent[] =>
  batch.map((event): IngestEvent => {
    const projectId = projectIds.get(event.token);
    return event.event === "$exception" && projectId !== undefined
      ? {
          ...event,
          properties: symbolicate(event.properties, lookupFor(projectId)),
        }
      : event;
  });

const isValidSet = (set: UploadedSet, asked: ReadonlySet<string>): boolean =>
  asked.has(lookupKey({ project_id: set.projectId, ref: set.ref })) &&
  set.storageKey.startsWith(`p/${set.projectId}/symbol-sets/`) &&
  !set.storageKey.endsWith(".index.json");

type SymbolSetLookup = (
  wanted: readonly Wanted[],
) => Effect.Effect<readonly UploadedSet[], unknown>;

interface Resolver {
  readonly lookup: SymbolSetLookup;
  readonly store: Store;
  readonly caches: SymbolCaches;
}

const findSets = ({ lookup, caches }: Resolver, wanted: readonly Wanted[]) =>
  Effect.gen(function* findUploadedSets() {
    const now = yield* Clock.currentTimeMillis;
    const answers = new Map<string, UploadedSet | null>();
    const misses: Wanted[] = [];
    for (const item of wanted) {
      const cached = caches.sets.get(lookupKey(item), now);
      if (cached === undefined) {
        misses.push(item);
      } else {
        answers.set(lookupKey(item), cached);
      }
    }
    if (misses.length > 0) {
      const asked = new Set(misses.map((item) => lookupKey(item)));
      const rows = (yield* lookup(misses)).filter((set) =>
        isValidSet(set, asked),
      );
      for (const set of rows) {
        answers.set(
          lookupKey({ project_id: set.projectId, ref: set.ref }),
          set,
        );
      }
      for (const item of misses) {
        const key = lookupKey(item);
        const set = answers.get(key) ?? null;
        answers.set(key, set);
        caches.sets.remember(key, set, now);
      }
    }
    return wanted.flatMap((item) => {
      const set = answers.get(lookupKey(item));
      return set === null || set === undefined ? [] : [set];
    });
  });

interface Progress {
  readonly loaded: Map<string, Loaded>;
  uploaded: ReadonlyMap<string, UploadedSet> | undefined;
}

const keyOf = (set: UploadedSet): string =>
  lookupKey({ project_id: set.projectId, ref: set.ref });

const loadSets = (
  resolver: Resolver,
  wanted: readonly Wanted[],
  progress: Progress,
) =>
  Effect.gen(function* loadSymbolSets() {
    const found = yield* findSets(resolver, wanted);
    progress.uploaded = new Map(found.map((set) => [keyOf(set), set]));
    for (const set of found.slice(MAX_SYMBOL_SETS_PER_BATCH)) {
      progress.loaded.set(keyOf(set), TOO_MANY_SETS);
    }
    const { store, caches } = resolver;
    const cache = caches.indexes;
    const sets = found.slice(0, MAX_SYMBOL_SETS_PER_BATCH);
    const inMemory = new Set(
      sets.filter((set) => cache.get(cacheKeyOf(set)) !== undefined),
    );
    let decoded = 0;
    for (const group of groupsOf(yield* plansOf(store, sets, inMemory))) {
      const reads =
        decoded < MAX_DECODED_BYTES_PER_BATCH
          ? yield* readAhead(store, group)
          : store;
      const later: Effect.Effect<void>[] = [];
      const loader = { store: { ...reads, put: store.put }, cache, later };
      for (const { set } of group) {
        if (decoded >= MAX_DECODED_BYTES_PER_BATCH) {
          progress.loaded.set(keyOf(set), OVER_MEMORY_BUDGET);
          continue;
        }
        const index = yield* load(loader, set);
        decoded += typeof index === "string" ? 0 : index.size;
        progress.loaded.set(keyOf(set), index);
      }
      yield* Effect.all(later, { concurrency: LOADS_AT_ONCE, discard: true });
    }
  });

interface Refusals {
  readonly cache: SymbolIndexCache;
  readonly late: string;
  readonly onOverBudget: (() => void) | undefined;
}

const resolveLoaded = (
  batch: readonly IngestEvent[],
  projectIds: ProjectIds,
  looked: readonly Wanted[],
  { loaded, uploaded }: Progress,
  { cache, late, onOverBudget }: Refusals,
): IngestEvent[] => {
  const asked = new Set(looked.map((item) => lookupKey(item)));
  const missing = (key: string, chunkId: string): Loaded => {
    const set = uploaded?.get(key);
    if (set !== undefined) {
      return cache.get(cacheKeyOf(set)) ?? late;
    }
    if (uploaded === undefined) {
      return late;
    }
    return chunkId.length <= MAX_CHUNK_ID_LENGTH && !asked.has(key)
      ? TOO_MANY_SETS
      : `No source map uploaded for chunk ${shortChunkId(chunkId)}`;
  };
  let frames = 0;
  return resolveWith(batch, projectIds, (projectId) => (chunkId) => {
    frames += 1;
    if (frames > MAX_FRAMES_PER_BATCH) {
      onOverBudget?.();
      return TOO_MANY_FRAMES;
    }
    const key = lookupKey({ project_id: projectId, ref: chunkId });
    return loaded.get(key) ?? missing(key, chunkId);
  });
};

const resolveWithin = (
  resolver: Resolver,
  { budgetMs, started, keepAlive, onCaptureTimeout }: Budget,
  batch: readonly IngestEvent[],
  projectIds: ProjectIds,
): Effect.Effect<readonly IngestEvent[]> => {
  const wanted = wantedOf(batch, projectIds);
  if (wanted.length === 0) {
    return Effect.succeed(batch);
  }
  return Effect.gen(function* resolveInBudget() {
    const looked = wanted
      .filter((item) => item.ref.length <= MAX_CHUNK_ID_LENGTH)
      .slice(0, MAX_LOOKUPS_PER_BATCH);
    const progress: Progress = { loaded: new Map(), uploaded: undefined };
    const fiber = yield* Effect.forkDetach(
      loadSets(resolver, looked, progress),
    );
    const now = yield* Clock.currentTimeMillis;
    const limit = Math.max(
      MIN_SYMBOLICATION_MS,
      budgetMs - (now - (started ?? now)),
    );
    const result = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(limit));
    if (Option.isNone(result)) {
      onCaptureTimeout?.();
      if (keepAlive !== undefined) {
        const context = yield* Effect.context();
        keepAlive(Effect.runPromiseWith(context)(Fiber.await(fiber)));
      }
      yield* Effect.logWarning("symbolication exceeded its ingest budget");
    }
    return resolveLoaded(batch, projectIds, looked, progress, {
      cache: resolver.caches.indexes,
      late: `${LATE} the ${limit} ms ingest budget`,
      onOverBudget: onCaptureTimeout,
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("symbolication failed", cause).pipe(
        Effect.as(resolveWith(batch, projectIds, () => () => FAILED)),
      ),
    ),
  );
};

interface Budget {
  readonly onCaptureTimeout: (() => void) | undefined;
  readonly budgetMs: number;
  readonly started: number | undefined;
  readonly keepAlive: ((work: Promise<unknown>) => void) | undefined;
}

interface SymbolResolverOptions {
  readonly lookup: SymbolSetLookup;
  readonly store: Store;
  readonly caches: SymbolCaches;
  readonly budgetMs?: number;
  readonly keepAlive?: (work: Promise<unknown>) => void;
}

export const makeSymbolResolver = (
  options: SymbolResolverOptions,
): SymbolicatorService => ({
  resolve: (batch, projectIds, onCaptureTimeout, started) =>
    resolveWithin(
      options,
      {
        onCaptureTimeout,
        budgetMs: options.budgetMs ?? SYMBOLICATION_BUDGET_MS,
        started,
        keepAlive: options.keepAlive,
      },
      batch,
      projectIds,
    ),
});
