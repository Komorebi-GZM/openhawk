import { cn } from "cn";
import type { ReactNode } from "react";

import { formatRelativeTime } from "@/client/lib/relative-time";

export const CHIP =
  "inline-flex max-w-full items-center gap-1.5 rounded-(--o-r-sm) px-2 py-0.5 align-middle text-(length:--o-t-xs) leading-[18px] font-medium tabular-nums [overflow-wrap:anywhere] [&>svg]:size-3.5 [&>svg]:flex-none";

const STATUS_COLORS: Readonly<Record<string, string>> = {
  active: "[--c:var(--o-bad)]",
  resolved: "[--c:var(--o-good)]",
  suppressed: "[--c:var(--o-ink-3)]",
};

export const MetaChip = ({
  children,
  status,
  className,
}: {
  readonly children: ReactNode;
  readonly status?: string;
  readonly className?: string;
}) => (
  <span
    className={cn(
      CHIP,
      "bg-(--o-fill) text-(--o-ink-2)",
      status === undefined ? undefined : STATUS_COLORS[status],
      className,
    )}
  >
    {status === undefined ? null : <span className="o-dot" aria-hidden />}
    {children}
  </span>
);

export const RelativeTime = ({ iso }: { readonly iso: string }) => (
  <time dateTime={iso} title={new Date(iso).toLocaleString()}>
    {formatRelativeTime(iso)}
  </time>
);

export const TimeChip = ({
  label,
  iso,
}: {
  readonly label: string;
  readonly iso: string;
}) => (
  <MetaChip>
    <span>
      {label} <RelativeTime iso={iso} />
    </span>
  </MetaChip>
);
