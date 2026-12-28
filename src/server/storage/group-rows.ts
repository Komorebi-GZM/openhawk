import { Predicate } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { within } from "../ingest/indexed-links.ts";
import { scalarText } from "./values.ts";

const MAX_GROUP_TYPE_LENGTH = 400;

type EventGroups = Readonly<Record<string, unknown>>;

export interface GroupUpdate {
  readonly type: string;
  readonly key: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

interface GroupUpdates {
  readonly types: readonly string[];
  readonly group?: GroupUpdate;
  readonly skipped: boolean;
}

const eventGroupsOf = (event: IngestEvent): EventGroups | undefined => {
  const { $groups: groups } = event.properties;
  return Predicate.isObject(groups) ? groups : undefined;
};

const asText = (value: unknown): string =>
  scalarText(value) ??
  (value === undefined ? "undefined" : JSON.stringify(value));

export const storedText = (value: unknown): string =>
  asText(value).replaceAll("\u0000", "\uFFFD");

const truthy = (value: unknown): boolean => Boolean(value);

export const hasInvalidGroupSet = (event: IngestEvent): boolean => {
  const set = event.properties["$group_set"];
  return (
    event.event === "$groupidentify" &&
    set !== undefined &&
    set !== null &&
    !Predicate.isObject(set)
  );
};

const typesOf = (types: readonly string[]): readonly string[] => [
  ...new Set(types.filter((type) => type.length <= MAX_GROUP_TYPE_LENGTH)),
];

export const groupUpdatesOf = (event: IngestEvent): GroupUpdates => {
  const named = Object.keys(eventGroupsOf(event) ?? {}).map((type) =>
    storedText(type),
  );
  const {
    $group_type: rawType,
    $group_key: rawKey,
    $group_set: set,
  } = event.properties;
  if (event.event !== "$groupidentify" || !truthy(rawType) || !truthy(rawKey)) {
    return { types: typesOf(named), skipped: false };
  }
  const type = storedText(rawType);
  const key = storedText(rawKey);
  if (
    type.length > MAX_GROUP_TYPE_LENGTH ||
    !within(key) ||
    hasInvalidGroupSet(event)
  ) {
    return { types: typesOf(named), skipped: true };
  }
  return {
    types: typesOf(
      set === undefined || set === null ? [...named, type] : [type, ...named],
    ),
    group: { type, key, properties: Predicate.isObject(set) ? set : {} },
    skipped: false,
  };
};

export const withGroupIndexes = <
  Row extends {
    readonly project_id: number;
    readonly properties: object;
    readonly groups?: EventGroups;
  },
>(
  events: readonly Row[],
  typeIndexes: ReadonlyMap<string, number>,
): Omit<Row, "groups">[] =>
  events.map(({ groups, ...row }) => {
    if (groups === undefined) {
      return row;
    }
    const added: Record<string, unknown> = {};
    for (const [type, key] of Object.entries(groups)) {
      const index = typeIndexes.get(`${row.project_id}:${storedText(type)}`);
      if (index !== undefined) {
        added[`$group_${index}`] = key;
      }
    }
    return { ...row, properties: { ...row.properties, ...added } };
  });
