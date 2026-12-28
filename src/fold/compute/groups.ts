import { Equal } from "effect";

import type { FoldEvent, Props } from "../page.ts";
import { applyOps, MOST_GROUP_BYTES } from "./properties.ts";
import type { ProjectSnapshot } from "./snapshot.ts";
import { earlier, pairKey } from "./snapshot.ts";

interface NewGroupType {
  readonly index: number;
  readonly type: string;
  readonly createdAt: string;
}

interface GroupWrite {
  readonly index: number;
  readonly key: string;
  readonly properties: Props;
  readonly createdAt: string;
}

export interface GroupWrites {
  readonly types: readonly NewGroupType[];
  readonly groups: readonly GroupWrite[];
}

export const GROUP_SLOTS = [0, 1, 2, 3, 4] as const;

const newTypes = (
  events: readonly FoldEvent[],
  known: ReadonlyMap<string, number>,
): NewGroupType[] => {
  const seen = new Map<string, string>();
  for (const event of events) {
    for (const type of event.group_types ?? []) {
      if (!known.has(type) && !seen.has(type)) {
        seen.set(type, event.ts);
      }
    }
  }
  const taken = new Set(known.values());
  const free = GROUP_SLOTS.filter((slot) => !taken.has(slot));
  return [...seen].flatMap(([type, createdAt], rank) => {
    const index = free[rank];
    return index === undefined ? [] : [{ index, type, createdAt }];
  });
};

export const foldGroups = (
  captured: readonly FoldEvent[],
  snapshot: ProjectSnapshot,
): GroupWrites => {
  const events = captured.filter((event) => event.makes_person === true);
  const types = newTypes(events, snapshot.groupTypes);
  const indexes = new Map([
    ...snapshot.groupTypes,
    ...types.map(({ type, index }) => [type, index] as const),
  ]);
  const incoming = new Map<
    string,
    Omit<GroupWrite, "properties"> & { readonly sets: Props[] }
  >();
  for (const event of events) {
    const index = indexes.get(event.group_type ?? "");
    if (index === undefined || event.group_key === undefined) {
      continue;
    }
    const at = pairKey(index, event.group_key);
    const seen = incoming.get(at);
    const sets = seen?.sets ?? [];
    sets.push(event.group_set ?? {});
    incoming.set(at, {
      index,
      key: event.group_key,
      sets,
      createdAt: earlier(seen?.createdAt ?? snapshot.now, event.ts),
    });
  }
  const groups = [...incoming].flatMap(([at, { sets, ...head }]) => {
    const stored = snapshot.groups.get(at);
    const properties = applyOps(
      stored?.properties ?? {},
      sets.map((set) => ({ set, set_once: {}, unset: [] })),
      MOST_GROUP_BYTES,
    );
    const createdAt = earlier(
      stored?.createdAt ?? head.createdAt,
      head.createdAt,
    );
    return createdAt === stored?.createdAt &&
      Equal.equals(properties, stored.properties)
      ? []
      : [{ ...head, properties, createdAt }];
  });
  return { types, groups };
};
