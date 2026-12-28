import { Clock, Console, Effect } from "effect";

export const MAX_WARNING_KEYS = 20;
export const WARNING_INTERVAL_MS = 60_000;

export const countWarnings = <Key extends string>(keys: Iterable<Key>) => {
  const counts = new Map<Key, number>();
  for (const key of keys) {
    const count = counts.get(key);
    if (count !== undefined) {
      counts.set(key, count + 1);
    } else if (counts.size < MAX_WARNING_KEYS) {
      counts.set(key, 1);
    }
  }
  return counts;
};

export class WarningThrottle<Key extends string> {
  private readonly keys = new Map<Key, { pending: number; loggedAt: number }>();

  private place(now: number) {
    if (this.keys.size < MAX_WARNING_KEYS) {
      return true;
    }
    for (const [key, entry] of this.keys) {
      if (entry.pending === 0 && now - entry.loggedAt >= WARNING_INTERVAL_MS) {
        this.keys.delete(key);
      }
    }
    return this.keys.size < MAX_WARNING_KEYS;
  }

  public take(
    counts: ReadonlyMap<Key, number>,
    now: number,
  ): ReadonlyMap<Key, number> {
    const due = new Map<Key, number>();
    for (const [key, count] of counts) {
      let entry = this.keys.get(key);
      if (entry === undefined) {
        if (!this.place(now)) {
          continue;
        }
        entry = { pending: 0, loggedAt: Number.NEGATIVE_INFINITY };
        this.keys.set(key, entry);
      }
      entry.pending += count;
      if (now - entry.loggedAt >= WARNING_INTERVAL_MS) {
        due.set(key, entry.pending);
        entry.pending = 0;
        entry.loggedAt = now;
      }
    }
    return due;
  }
}

export const warnThrottled = <Key extends string>(
  keys: Iterable<Key>,
  throttle: WarningThrottle<Key>,
  warningOf: (key: Key, count: number) => object,
) =>
  Effect.gen(function* warn() {
    const due = throttle.take(
      countWarnings(keys),
      yield* Clock.currentTimeMillis,
    );
    yield* Effect.forEach(
      due,
      ([key, count]) => Console.warn(warningOf(key, count)),
      { discard: true },
    );
  });
