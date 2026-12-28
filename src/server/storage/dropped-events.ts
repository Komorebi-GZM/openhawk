import { Effect } from "effect";

import type { IngestEvent } from "../ingest/envelope.ts";
import { hasInvalidGroupSet, storedText } from "./group-rows.ts";

const MAX_GROUP_TEXT = 400;

export type DropReason =
  | "event_too_large"
  | "group_key_too_large"
  | "group_type_too_large"
  | "invalid_group_set"
  | "snapshot_outside_replay";

const tooLong = (value: unknown) =>
  value !== undefined && storedText(value).length > MAX_GROUP_TEXT;

export const dropReason = (event: IngestEvent): DropReason | undefined => {
  if (event.event === "$snapshot") {
    return "snapshot_outside_replay";
  }
  if (
    event.event !== "$groupidentify" ||
    event.properties["$process_person_profile"] === false
  ) {
    return undefined;
  }
  if (tooLong(event.properties["$group_type"])) {
    return "group_type_too_large";
  }
  if (tooLong(event.properties["$group_key"])) {
    return "group_key_too_large";
  }
  return hasInvalidGroupSet(event) ? "invalid_group_set" : undefined;
};

export const warnDropped = (reasons: readonly string[]) =>
  Effect.forEach(
    Map.groupBy(reasons, (reason) => reason),
    ([reason, { length }]) =>
      Effect.logWarning("capture dropped events", { reason, count: length }),
    { discard: true },
  );
