import { Result } from "effect";

import type { DecodedBlock, FoldEvent, ProjectRows } from "../page.ts";
import type { GroupWrites } from "./groups.ts";
import { foldGroups } from "./groups.ts";
import type { PersonWrites } from "./persons.ts";
import { foldPersons } from "./persons.ts";
import type { HiddenReceipt } from "./receipts.ts";
import { claimReceipts, hiddenReceipts } from "./receipts.ts";
import type { RecordingWrites } from "./recordings.ts";
import { foldRecordings } from "./recordings.ts";
import type { ProjectSnapshot } from "./snapshot.ts";
import { fencedAt } from "./snapshot.ts";
import type {
  EventCount,
  IssueTally,
  NewPropertyType,
  SymbolStamp,
} from "./tallies.ts";
import {
  countEvents,
  firstArrival,
  stampSymbols,
  tallyIssues,
  typeProperties,
} from "./tallies.ts";

interface Receipt {
  readonly uuid: string;
  readonly event: string;
  readonly utcDay: number;
  readonly receivedAt: string;
}

export interface ProjectWrites {
  readonly receipts: readonly Receipt[];
  readonly hidden: readonly HiddenReceipt[];
  readonly recordings: RecordingWrites;
  readonly persons: PersonWrites;
  readonly groups: GroupWrites;
  readonly issues: readonly IssueTally[];
  readonly symbols: SymbolStamp | null;
  readonly counts: readonly EventCount[];
  readonly firstArrival: string | null;
  readonly propertyTypes: readonly NewPropertyType[];
}

export interface Refusal {
  readonly state: "OH001" | "OH002" | "OH003";
  readonly message: string;
}

const refuse = (state: Refusal["state"], message: string) =>
  Result.fail<Refusal>({ state, message });

const keptEvents = (
  claimed: readonly FoldEvent[],
  { aliases, expiredBefore }: ProjectSnapshot,
) =>
  claimed.filter(
    (event) =>
      event.ts >= expiredBefore &&
      ![event.distinct_id, event.merge_source].some(
        (id) =>
          id !== undefined &&
          fencedAt(event.received_at, aliases.get(id)?.fence?.cutoffReceivedAt),
      ),
  );

export const foldProject = (
  rows: ProjectRows,
  snapshot: ProjectSnapshot,
  testId: string,
): Result.Result<ProjectWrites | null, Refusal> => {
  if ((snapshot.project?.deletingAt ?? snapshot.retiredAt) !== null) {
    return Result.succeed(null);
  }
  if (snapshot.project === null) {
    return refuse("OH001", "Missing Basin project without deletion evidence");
  }
  const hidden = hiddenReceipts(rows.captured, snapshot);
  const { claimed, repeats } = claimReceipts(rows.captured, snapshot, hidden);
  const events = keptEvents(claimed, snapshot);
  const firsts = events.filter((event) => !repeats.has(event));
  if (events.some((event) => !event.projectable)) {
    return refuse("OH002", "Unprojectable stream event");
  }
  const blocks = rows.blocks.filter(
    (block): block is DecodedBlock => block.decoded,
  );
  if (blocks.length < rows.blocks.length) {
    return refuse("OH003", "Recording scope mismatch");
  }
  const { true: retired = [], false: live = [] } = Object.groupBy(
    blocks,
    (block) =>
      fencedAt(
        block.received_at,
        snapshot.aliases.get(block.distinct_id)?.fence?.recordingsThrough,
      )
        ? "true"
        : "false",
  );
  const persons = foldPersons(firsts, snapshot);
  if (typeof persons === "string") {
    return refuse("OH002", persons);
  }
  return Result.succeed({
    receipts: claimed.map((event) => ({
      uuid: event.uuid,
      event: event.event,
      utcDay: event.utc_day,
      receivedAt: event.received_at,
    })),
    hidden,
    recordings: foldRecordings(rows, retired, live, snapshot),
    persons,
    groups: foldGroups(firsts, snapshot),
    issues: tallyIssues(events),
    symbols: stampSymbols(events),
    counts: countEvents(events),
    firstArrival: firstArrival(events, testId),
    propertyTypes: typeProperties(events),
  });
};
