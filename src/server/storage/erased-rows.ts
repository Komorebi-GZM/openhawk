import { Predicate } from "effect";

import type {
  ArrivedEvent,
  ErasedPerson,
} from "../../event-erasure/event-erasure.ts";
import { isoAt } from "../lib/time.ts";
import type { FileRow } from "./event-file-stats.ts";
import { micros } from "./identity-build.ts";

export const ERASED_COLUMNS = ["project_id", "distinct_id", "received_at"];

export interface ErasedRows {
  readonly projectOf: (row: FileRow) => number | null;
  readonly eventOf: (row: FileRow) => ArrivedEvent | null;
}

const instantOf = (value: unknown) =>
  value instanceof Date ? BigInt(value.getTime()) * 1000n : value;

export const erasedRows = (
  people: readonly ErasedPerson[],
  projects: readonly number[],
): ErasedRows => {
  const deleted = new Set(projects);
  const cutoffs = new Map<number, Map<string, bigint>>();
  for (const { projectId, distinctId, through } of people) {
    const ofProject = cutoffs.get(projectId) ?? new Map<string, bigint>();
    ofProject.set(distinctId, micros(through));
    cutoffs.set(projectId, ofProject);
  }
  const eventOf = (row: FileRow) => {
    const projectId = Number(row["project_id"]);
    const distinctId = row["distinct_id"];
    if (!Predicate.isString(distinctId)) {
      return null;
    }
    const cutoff = cutoffs.get(projectId)?.get(distinctId);
    const received = instantOf(row["received_at"]);
    return cutoff !== undefined &&
      typeof received === "bigint" &&
      received <= cutoff
      ? { projectId, distinctId, receivedAt: isoAt(Number(received / 1000n)) }
      : null;
  };
  return {
    eventOf,
    projectOf: (row) => {
      const projectId = Number(row["project_id"]);
      return deleted.has(projectId)
        ? projectId
        : (eventOf(row)?.projectId ?? null);
    },
  };
};
