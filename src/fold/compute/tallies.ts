import type { PropertyType } from "../../property-types/property-types.ts";
import type { FoldEvent } from "../page.ts";
import { earlier, later, pairKey, spanOf } from "./snapshot.ts";

export interface EventCount {
  readonly hour: string;
  readonly event: string;
  readonly count: number;
}

export interface IssueTally {
  readonly fingerprint: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly severity: string | null;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly occurrences: number;
}

export interface NewPropertyType {
  readonly name: string;
  readonly type: PropertyType;
  readonly receivedAt: string;
}

export interface SymbolStamp {
  readonly refs: readonly string[];
  readonly usedAt: string;
}

export const countEvents = (events: readonly FoldEvent[]): EventCount[] => {
  const counts = new Map<string, EventCount>();
  for (const { ts, event } of events) {
    const hour = `${ts.slice(0, 13)}:00:00.000Z`;
    const key = pairKey(hour, event);
    counts.set(key, {
      hour,
      event,
      count: (counts.get(key)?.count ?? 0) + 1,
    });
  }
  return [...counts.values()];
};

export const tallyIssues = (events: readonly FoldEvent[]): IssueTally[] => {
  const issues = new Map<string, IssueTally>();
  for (const event of events) {
    if (event.fingerprint === undefined) {
      continue;
    }
    const seen = issues.get(event.fingerprint);
    issues.set(event.fingerprint, {
      fingerprint: event.fingerprint,
      name: seen?.name ?? event.issue_name ?? null,
      description: seen?.description ?? event.issue_description ?? null,
      severity: seen === undefined ? (event.severity ?? null) : seen.severity,
      firstSeen: earlier(seen?.firstSeen ?? event.ts, event.ts),
      lastSeen: later(seen?.lastSeen ?? event.ts, event.ts),
      occurrences: (seen?.occurrences ?? 0) + 1,
    });
  }
  return [...issues.values()];
};

export const stampSymbols = (
  events: readonly FoldEvent[],
): SymbolStamp | null => {
  const resolved = events.filter(
    (event) => (event.chunk_refs ?? []).length > 0,
  );
  const span = spanOf(resolved.map((event) => event.received_at));
  return span === null
    ? null
    : {
        refs: [...new Set(resolved.flatMap((event) => event.chunk_refs ?? []))],
        usedAt: span.last,
      };
};

export const firstArrival = (
  events: readonly FoldEvent[],
  testId: string,
): string | null =>
  spanOf(
    events
      .filter((event) => event.distinct_id !== testId)
      .map((event) => event.received_at),
  )?.first ?? null;

export const typeProperties = (
  events: readonly FoldEvent[],
): NewPropertyType[] => {
  const lists = new Set<FoldEvent["property_types"]>();
  const types = new Map<string, NewPropertyType>();
  for (const { property_types: list, received_at: receivedAt } of events) {
    if (list === undefined || lists.has(list)) {
      continue;
    }
    lists.add(list);
    for (const [name, type] of list) {
      if (!types.has(name)) {
        types.set(name, { name, type, receivedAt });
      }
    }
  }
  return [...types.values()];
};
