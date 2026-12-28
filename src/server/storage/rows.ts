import { Effect } from "effect";

import { issueTitle } from "../errors/exception-properties.ts";
import type { Severity } from "../errors/severity.ts";
import { initialSeverity } from "../errors/severity.ts";
import type { IngestEvent } from "../ingest/envelope.ts";
import type { GroupUpdate } from "./group-rows.ts";
import { groupUpdatesOf } from "./group-rows.ts";
import type { PersonOps } from "./person-ops.ts";
import { extractOps, isAiEvent } from "./person-ops.ts";

export type ProjectIds = ReadonlyMap<string, number>;

interface Issue {
  readonly fingerprint: string;
  readonly name: string;
  readonly description: string;
  readonly severity: Severity | null;
}

interface Rows {
  readonly projectable: boolean;
  readonly issue?: Issue;
  readonly ops?: PersonOps;
  readonly groupTypes: readonly string[];
  readonly group?: GroupUpdate;
}

export type ProjectedEvent = IngestEvent & {
  readonly fingerprint: string | null;
};

const UNSTORED_EVENTS = new Set(["$snapshot", "$$heatmap"]);

const issueOf = ({
  event,
  fingerprint,
  properties,
}: ProjectedEvent): Issue | undefined =>
  event === "$exception" && fingerprint !== null
    ? {
        fingerprint,
        ...issueTitle(properties),
        severity: initialSeverity(properties),
      }
    : undefined;

export const toRows = (event: ProjectedEvent): Effect.Effect<Rows> =>
  Effect.gen(function* () {
    if (UNSTORED_EVENTS.has(event.event)) {
      return { projectable: false, groupTypes: [] };
    }
    const issue = issueOf(event);
    const stored = { projectable: true, ...(issue && { issue }) };
    if (
      event.event === "$exception" ||
      isAiEvent(event.event) ||
      event.properties["$process_person_profile"] === false
    ) {
      return { ...stored, groupTypes: [] };
    }
    const { types, group, skipped } = groupUpdatesOf(event);
    if (skipped) {
      yield* Effect.logWarning("fold skipped stored group updates", {
        count: 1,
      });
    }
    return {
      ...stored,
      ops: extractOps(event.event, event.properties),
      groupTypes: types,
      ...(group && { group }),
    };
  });
