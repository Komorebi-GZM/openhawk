import type { FoldEvent } from "../page.ts";
import type { ProjectSnapshot, StoredReceipt } from "./snapshot.ts";
import { earlier, fencedAt, pairKey } from "./snapshot.ts";

export interface HiddenReceipt {
  readonly uuid: string;
  readonly event: string;
  readonly hideAfter: string;
}

const receiptKey = (event: FoldEvent) => pairKey(event.uuid, event.event);

export const claimReceipts = (
  events: readonly FoldEvent[],
  snapshot: ProjectSnapshot,
  hiddenNow: readonly HiddenReceipt[],
) => {
  const receipts = new Map<string, readonly StoredReceipt[]>(snapshot.receipts);
  const hidden = new Map([
    ...snapshot.hidden,
    ...hiddenNow.map(
      ({ uuid, event, hideAfter }) =>
        [pairKey(uuid, event), hideAfter] as const,
    ),
  ]);
  const claimed: FoldEvent[] = [];
  const repeats = new Set<FoldEvent>();
  for (const event of events) {
    const key = receiptKey(event);
    const held = receipts.get(key) ?? [];
    const hideAfter = hidden.get(key);
    if (
      held.every(({ utcDay }) => utcDay !== event.utc_day) &&
      (hideAfter === undefined || event.received_at <= hideAfter)
    ) {
      receipts.set(key, [
        ...held,
        { utcDay: event.utc_day, receivedAt: event.received_at },
      ]);
      claimed.push(event);
      if (event.again === true || held.length > 0) {
        repeats.add(event);
      }
    }
  }
  return { claimed, repeats };
};

export const hiddenReceipts = (
  events: readonly FoldEvent[],
  snapshot: ProjectSnapshot,
): HiddenReceipt[] => {
  const hidden = new Map<string, HiddenReceipt>();
  for (const event of events) {
    const cutoff = snapshot.aliases.get(event.distinct_id)?.fence
      ?.cutoffReceivedAt;
    const key = receiptKey(event);
    const copies = [
      event.received_at,
      ...(snapshot.receipts.get(key) ?? []).map(
        (receipt) => receipt.receivedAt,
      ),
    ];
    let hideAfter: string | null =
      hidden.get(key)?.hideAfter ?? snapshot.hidden.get(key) ?? null;
    const before = hideAfter;
    for (const receivedAt of copies) {
      if (fencedAt(receivedAt, cutoff)) {
        hideAfter = earlier(hideAfter, receivedAt);
      }
    }
    if (hideAfter !== null && hideAfter !== before) {
      hidden.set(key, { uuid: event.uuid, event: event.event, hideAfter });
    }
  }
  return [...hidden.values()];
};
