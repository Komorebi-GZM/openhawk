import type { Issue } from "@/client/api/issues";
import {
  IssueSeverity,
  IssueStatusBadge,
} from "@/client/components/IssueStatusBadge";
import { MetaChip, TimeChip } from "@/client/components/Metadata";
import type { EventRange } from "@/client/lib/event-range";
import { rangeText } from "@/client/lib/event-range";

export const IssueMetadata = ({
  issue,
  range,
  device,
}: {
  readonly issue: Issue;
  readonly range: EventRange;
  readonly device: string | undefined;
}) => {
  const { occurrences = 0 } = issue.impact;
  return (
    <>
      <IssueStatusBadge status={issue.status} />
      <IssueSeverity severity={issue.severity ?? null} />
      <MetaChip>
        {occurrences.toLocaleString()} {occurrences === 1 ? "event" : "events"}{" "}
        in {rangeText(range)}
      </MetaChip>
      <TimeChip label="Last seen" iso={issue.last_seen} />
      <TimeChip label="First seen" iso={issue.first_seen} />
      {device === "" ? null : (
        <MetaChip>
          {device ?? <span className="o-ghost w-24" aria-hidden />}
        </MetaChip>
      )}
    </>
  );
};
