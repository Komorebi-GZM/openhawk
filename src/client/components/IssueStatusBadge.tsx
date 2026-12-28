import type { ListedIssue, IssueStatus } from "@/client/api/issues";
import { isIssueStatus } from "@/client/api/issues";
import { MetaChip } from "@/client/components/Metadata";

export const STATUS_LABELS: Readonly<Record<IssueStatus, string>> = {
  active: "Active",
  resolved: "Resolved",
  suppressed: "Ignored",
};

export const IssueStatusBadge = ({ status }: { readonly status: string }) => (
  <MetaChip status={status}>
    {isIssueStatus(status) ? STATUS_LABELS[status] : status}
  </MetaChip>
);

const severityLabel = (severity: NonNullable<ListedIssue["severity"]>) =>
  severity.charAt(0).toUpperCase() + severity.slice(1);

export const IssueSeverity = ({
  severity,
}: {
  readonly severity: ListedIssue["severity"];
}) =>
  severity === null ? null : (
    <MetaChip>{severityLabel(severity)} severity</MetaChip>
  );

export const SeverityLevel = ({
  severity,
}: {
  readonly severity: ListedIssue["severity"];
}) =>
  severity === null ? null : (
    <MetaChip className={severity === "critical" ? "text-(--o-bad)" : ""}>
      {severityLabel(severity)}
    </MetaChip>
  );
