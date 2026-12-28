import { RangeSelect, ShowRange } from "@/client/components/EventRange";
import { Notice, Panel, PanelHead } from "@/client/components/optic";
import { QueryError } from "@/client/components/QueryState";
import type { EventRange } from "@/client/lib/event-range";
import {
  EVENT_RANGES,
  longerRangeWith,
  rangeText,
} from "@/client/lib/event-range";

export const QuietIssue = ({
  lastSeen,
  range,
  onPick,
}: {
  readonly lastSeen: string;
  readonly range: EventRange;
  readonly onPick: (range: EventRange) => void;
}) => {
  const longer = longerRangeWith(range, lastSeen);
  return longer === undefined ? null : (
    <Notice
      tone="info"
      role="status"
      className="mx-(--o-pad) mb-3 items-center! max-sm:flex-wrap [&>svg]:mt-0! max-sm:[&>.o-btn]:ml-6 max-sm:[&>span]:basis-[calc(100%-24px)]"
      actions={<ShowRange range={longer} onPick={onPick} />}
    >
      No events in {rangeText(range)}. These are from the last hour it was seen.
    </Notice>
  );
};

export const UnreadIssue = ({
  error,
  range,
  onPick,
  onRetry,
}: {
  readonly error: unknown;
  readonly range: EventRange;
  readonly onPick: (range: EventRange) => void;
  readonly onRetry: () => void;
}) => (
  <Panel open>
    <PanelHead
      title="Events"
      actions={
        <RangeSelect
          range={range}
          ranges={EVENT_RANGES}
          align="end"
          onPick={onPick}
        />
      }
    />
    <QueryError error={error} onRetry={onRetry} />
  </Panel>
);
