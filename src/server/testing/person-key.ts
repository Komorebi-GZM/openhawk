import { distinctIdKey } from "../../persons/person-key.ts";
import type { PersonKeyEntry } from "../storage/person-identity.ts";
import { receivedBy } from "../storage/person-identity.ts";

export const personKeyOf = (
  entries: ReadonlyMap<string, PersonKeyEntry>,
  distinctId: string,
  receivedAt: string,
): string => {
  const entry = entries.get(distinctId);
  if (entry === undefined) {
    return distinctIdKey(distinctId);
  }
  for (const interval of entry.retired) {
    if (receivedBy(receivedAt, interval.through)) {
      return interval.key;
    }
  }
  return entry.key;
};
