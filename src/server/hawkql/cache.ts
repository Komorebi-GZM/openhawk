import { Clock, Effect } from "effect";
import { Digest } from "effect/crypto";

import type { KeyFacts } from "../../lake-scope/lake-scope.ts";
import { ApiError } from "../api/errors.ts";
import type { Tier } from "./compile/index.ts";

export interface CacheLimits {
  readonly maxBytes: number;
  readonly entryBytes: number;
  readonly projectBytes?: number;
  readonly overheadBytes?: number;
  readonly ttlMs: number;
  readonly breakAfter: number;
}

export const CACHE_LIMITS: CacheLimits = {
  maxBytes: 24 * 1024 * 1024,
  entryBytes: 2 * 1024 * 1024,
  projectBytes: 8 * 1024 * 1024,
  overheadBytes: 512,
  ttlMs: 60_000,
  breakAfter: 2,
};

const MAX_BREAKERS = 1000;

export const rowBytes = (
  value: { readonly results: readonly (readonly unknown[])[] },
  limit: number,
): number => {
  let total = 0;
  for (const row of value.results) {
    total += JSON.stringify(row).length;
    if (total > limit) {
      break;
    }
  }
  return total;
};

interface Entry {
  readonly data: Uint8Array;
  readonly project: string;
  readonly bytes: number;
  readonly expires: number;
}

interface Breaker {
  readonly failures: number;
  readonly error: ApiError;
}

const deterministic = (error: unknown): error is ApiError =>
  error instanceof ApiError && (error.status === 400 || error.status === 422);

export class ResultCache<Value, Failure> {
  private readonly entries = new Map<string, Entry>();
  private readonly breakers = new Map<string, Breaker>();
  private bytes = 0;

  private readonly limits: CacheLimits;
  private readonly encode: (value: Value) => Uint8Array;
  private readonly decode: (data: Uint8Array) => Value;
  private readonly projectBytes = new Map<string, number>();
  private readonly measure:
    | ((value: Value, limit: number) => number)
    | undefined;

  public constructor(
    limits: CacheLimits,
    encode: (value: Value) => Uint8Array,
    decode: (data: Uint8Array) => Value,
    measure?: (value: Value, limit: number) => number,
  ) {
    this.limits = limits;
    this.encode = encode;
    this.decode = decode;
    this.measure = measure;
  }

  private forget(key: string, entry: Entry) {
    this.entries.delete(key);
    this.bytes -= entry.bytes;
    const remaining = (this.projectBytes.get(entry.project) ?? 0) - entry.bytes;
    if (remaining <= 0) {
      this.projectBytes.delete(entry.project);
    } else {
      this.projectBytes.set(entry.project, remaining);
    }
  }

  public hit(key: string, now: number): Value | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expires <= now) {
      this.forget(key, entry);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return this.decode(entry.data);
  }

  public openCircuit(key: string): ApiError | undefined {
    const breaker = this.breakers.get(key);
    return breaker !== undefined && breaker.failures >= this.limits.breakAfter
      ? breaker.error
      : undefined;
  }

  public remember(key: string, value: Value, now: number) {
    this.breakers.delete(key);
    const current = this.entries.get(key);
    if (current !== undefined && current.expires > now) {
      return;
    }
    const overhead = this.limits.overheadBytes ?? 0;
    const projectLimit = this.limits.projectBytes ?? this.limits.maxBytes;
    const keep = Math.min(this.limits.entryBytes, projectLimit);
    if (
      this.measure !== undefined &&
      this.measure(value, keep - overhead) + overhead > keep
    ) {
      return;
    }
    const data = this.encode(value);
    const bytes = data.byteLength + overhead;
    if (bytes > keep) {
      return;
    }
    const previous = this.entries.get(key);
    if (previous !== undefined) {
      this.forget(key, previous);
    }
    const project = key.split(":", 1)[0] ?? "";
    this.entries.set(key, {
      data,
      bytes,
      project,
      expires: now + this.limits.ttlMs,
    });
    this.bytes += bytes;
    this.projectBytes.set(
      project,
      (this.projectBytes.get(project) ?? 0) + bytes,
    );
    for (const [oldest, entry] of this.entries) {
      if ((this.projectBytes.get(project) ?? 0) <= projectLimit) {
        break;
      }
      if (entry.project === project) {
        this.forget(oldest, entry);
      }
    }
    for (const [oldest, entry] of this.entries) {
      if (this.bytes <= this.limits.maxBytes) {
        break;
      }
      this.forget(oldest, entry);
    }
  }

  public failed(key: string, error: Failure) {
    if (!deterministic(error)) {
      this.breakers.delete(key);
      return;
    }
    const failures = (this.breakers.get(key)?.failures ?? 0) + 1;
    this.breakers.delete(key);
    this.breakers.set(key, { failures, error });
    for (const oldest of this.breakers.keys()) {
      if (this.breakers.size <= MAX_BREAKERS) {
        break;
      }
      this.breakers.delete(oldest);
    }
  }
}

export const cached = <Value, Failure, Requirements>(
  cache: ResultCache<Value, Failure>,
  key: string,
  run: Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, Failure | ApiError, Requirements> =>
  Effect.gen(function* () {
    const hit = cache.hit(key, yield* Clock.currentTimeMillis);
    if (hit !== undefined) {
      return hit;
    }
    const open = cache.openCircuit(key);
    if (open !== undefined) {
      return yield* open;
    }
    return yield* run.pipe(
      Effect.tap((value) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          cache.remember(key, value, now);
        }),
      ),
      Effect.tapError((error) =>
        Effect.sync(() => {
          cache.failed(key, error);
        }),
      ),
    );
  });

export interface KeyParts {
  readonly projectId: number;
  readonly tier: Tier;
  readonly query: string;
  readonly parameters: unknown;
  readonly events: number;
  readonly facts: KeyFacts | undefined;
}

export const cacheKey = (parts: KeyParts) =>
  Effect.map(
    Digest.Digest.use((digest) =>
      digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(JSON.stringify(parts)),
      ),
    ),
    (hash) => `${parts.projectId}:${hash}`,
  );
