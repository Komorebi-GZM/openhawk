import { Array, Effect, Option } from "effect";

import { EventErasure } from "../../event-erasure/event-erasure.ts";
import type {
  ArrivedEvent,
  Covered,
} from "../../event-erasure/event-erasure.ts";
import { PAGE_ROWS } from "./basin-page.ts";
import type { Page } from "./basin-page.ts";
import type { StreamOrigin } from "./stream-record.ts";

export const oldestOfEach = (events: readonly ArrivedEvent[]) => {
  const oldest = new Map<string, ArrivedEvent>();
  for (const event of events) {
    const key = JSON.stringify([event.projectId, event.distinctId]);
    const known = oldest.get(key);
    if (known === undefined || event.receivedAt < known.receivedAt) {
      oldest.set(key, event);
    }
  }
  return [...oldest.values()];
};

const receivedBy = (rows: readonly StreamOrigin[], through: number) =>
  rows.flatMap(
    ({
      project_id: projectId,
      distinct_id: distinctId,
      received_at: receivedAt,
    }) =>
      distinctId === null ||
      receivedAt === null ||
      Date.parse(receivedAt) > through
        ? []
        : [{ projectId, distinctId, receivedAt }],
  );

export const reopenForLate = (
  covered: Option.Option<Covered>,
  { rows, unread = [], passed = [] }: Pick<Page, "rows" | "unread" | "passed">,
) =>
  Effect.gen(function* () {
    if (Option.isNone(covered)) {
      return;
    }
    const through = covered.value.through.epochMilliseconds;
    const events = oldestOfEach(
      receivedBy([...rows, ...unread, ...passed], through),
    );
    const { reopen } = yield* EventErasure;
    yield* Effect.forEach(Array.chunksOf(events, PAGE_ROWS), reopen);
  });
