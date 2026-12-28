import type { UploadedSet } from "../../symbol-sets/symbol-sets.ts";
import { GroupingCache } from "../errors/grouping-cache.ts";
import type { SymbolIndex } from "../errors/symbol-index.ts";

export type Loaded = SymbolIndex | string;

const MAX_CACHED_BYTES = 32 * 1024 * 1024;
const UTF16_BYTES = 2;
const SYMBOL_SET_LOOKUP_TTL_MS = 60_000;
const MAX_LOOKUP_ENTRIES = 10_000;
const MAX_LOOKUP_BYTES = 4 * 1024 * 1024;

const MAX_INDEX_ENTRIES = 4096;
const sizeOf = (key: string, loaded: Loaded): number =>
  128 +
  key.length * UTF16_BYTES +
  (typeof loaded === "string" ? loaded.length * UTF16_BYTES : loaded.size);

export class SymbolIndexCache {
  private readonly entries = new Map<string, Loaded>();
  private bytes = 0;

  public get(key: string): Loaded | undefined {
    const cached = this.entries.get(key);
    return cached === undefined ? undefined : this.remember(key, cached);
  }

  public remember(key: string, loaded: Loaded): Loaded {
    this.forget(key);
    if (sizeOf(key, loaded) > MAX_CACHED_BYTES) {
      return loaded;
    }
    this.entries.set(key, loaded);
    this.bytes += sizeOf(key, loaded);
    for (const oldest of this.entries.keys()) {
      if (
        this.bytes <= MAX_CACHED_BYTES &&
        this.entries.size <= MAX_INDEX_ENTRIES
      ) {
        break;
      }
      this.forget(oldest);
    }
    return loaded;
  }

  private forget(key: string): void {
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      this.bytes -= sizeOf(key, cached);
      this.entries.delete(key);
    }
  }
}

interface LookupEntry {
  readonly set: UploadedSet | null;
  readonly expires: number;
  readonly bytes: number;
}

const ENTRY_OVERHEAD_BYTES = 128;
const lookupBytes = (key: string, set: UploadedSet | null): number =>
  ENTRY_OVERHEAD_BYTES +
  (key.length +
    (set === null
      ? 0
      : set.ref.length + set.storageKey.length + set.contentHash.length)) *
    UTF16_BYTES;

class SymbolSetLookupCache {
  private readonly entries = new Map<string, LookupEntry>();
  private bytes = 0;

  public get(key: string, now: number): UploadedSet | null | undefined {
    const cached = this.entries.get(key);
    if (cached === undefined) {
      return undefined;
    }
    this.forget(key);
    if (cached.expires <= now) {
      return undefined;
    }
    this.entries.set(key, cached);
    this.bytes += cached.bytes;
    return cached.set;
  }

  public remember(key: string, set: UploadedSet | null, now: number): void {
    this.forget(key);
    const bytes = lookupBytes(key, set);
    if (bytes > MAX_LOOKUP_BYTES) {
      return;
    }
    this.entries.set(key, {
      set,
      expires: now + SYMBOL_SET_LOOKUP_TTL_MS,
      bytes,
    });
    this.bytes += bytes;
    for (const oldest of this.entries.keys()) {
      if (
        this.entries.size <= MAX_LOOKUP_ENTRIES &&
        this.bytes <= MAX_LOOKUP_BYTES
      ) {
        break;
      }
      this.forget(oldest);
    }
  }

  private forget(key: string): void {
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      this.bytes -= cached.bytes;
      this.entries.delete(key);
    }
  }
}

export interface SymbolCaches {
  readonly grouping: GroupingCache;
  readonly indexes: SymbolIndexCache;
  readonly sets: SymbolSetLookupCache;
}

export const makeSymbolCaches = (): SymbolCaches => ({
  grouping: new GroupingCache(),
  indexes: new SymbolIndexCache(),
  sets: new SymbolSetLookupCache(),
});
