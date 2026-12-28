import { Effect } from "effect";

import { Fold } from "../../fold/fold.ts";
import type { DeleteFlags } from "../../fold/fold.ts";
import { parseUuid } from "../lib/ids.ts";
import { tooLongToStore } from "../storage/merge-ids.ts";
import { eraseNowOrLater } from "../storage/replay-erasures.ts";
import { ReplayStore } from "../storage/replay-store.ts";
import { refuseOutdated } from "./refuse-outdated.ts";

interface DeleteTarget {
  readonly ids?: readonly string[];
  readonly distinctIds?: readonly string[];
}

interface DeleteSummary {
  readonly persons_found: number;
  readonly persons_deleted: number;
  readonly persons_queued_for_deletion: 0;
  readonly events_queued_for_deletion: boolean;
  readonly recordings_queued_for_deletion: boolean;
  readonly deletion_errors: readonly never[];
}

const targetOf = ({ ids = [], distinctIds = [] }: DeleteTarget) => {
  const personIds = ids.flatMap((id) => parseUuid(id) ?? []);
  return personIds.length > 0
    ? { personIds }
    : { distinctIds: distinctIds.filter((id) => !tooLongToStore(id)) };
};

export const deletePersons = Effect.fn("Persons.deletePersons")(
  function* deletePersons(
    projectId: number,
    target: DeleteTarget,
    flags: DeleteFlags,
  ) {
    yield* refuseOutdated;
    const fold = yield* Fold;
    const { found, sessions } = yield* fold.apply({
      _tag: "DeletePersons",
      projectId,
      target: targetOf(target),
      flags,
    });
    yield* eraseNowOrLater(yield* ReplayStore, sessions);
    const summary: DeleteSummary = {
      persons_found: found,
      persons_deleted: flags.keepPerson ? 0 : found,
      persons_queued_for_deletion: 0,
      events_queued_for_deletion: flags.deleteEvents && found > 0,
      recordings_queued_for_deletion: flags.deleteRecordings && found > 0,
      deletion_errors: [],
    };
    return summary;
  },
);
