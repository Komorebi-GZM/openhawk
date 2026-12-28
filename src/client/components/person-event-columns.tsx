import type { ColumnDef } from "@tanstack/react-table";

import type { RecentEvent } from "@/client/api/activity";
import { RelativeTime } from "@/client/components/Metadata";
import { watchColumns } from "@/client/components/watch-column";
import { detailOf, titleOf } from "@/client/lib/describe-event";

export const personEventColumns = (
  projectId: number,
  watchable: ReadonlySet<string>,
  short: (url: string) => string,
): ColumnDef<RecentEvent>[] => [
  {
    id: "event",
    header: "Event",
    meta: { width: "minmax(160px, 1fr)" },
    cell: ({ row: { original } }) => (
      <>
        <span className="oh-strong">{titleOf(original)}</span>
        {original.event === "$exception" ? (
          <span className="ml-2 text-(--o-ink-3)">{detailOf(original)}</span>
        ) : null}
      </>
    ),
  },
  {
    id: "url",
    header: "Page",
    meta: { width: "minmax(160px, 1fr)" },
    cell: ({ row: { original } }) =>
      original.url === null ? null : (
        <span title={original.url}>{short(original.url)}</span>
      ),
  },
  {
    id: "when",
    header: "Occurred",
    meta: { width: "128px", align: "end" },
    cell: ({ row: { original } }) => <RelativeTime iso={original.timestamp} />,
  },
  ...watchColumns<RecentEvent>(
    projectId,
    watchable,
    ({ event, session_id: session, uuid }) => ({
      session: event === "$web_vitals" ? null : session,
      event: uuid,
    }),
  ),
];
