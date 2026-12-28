import { UserIcon } from "@phosphor-icons/react";
import type { ColumnDef } from "@tanstack/react-table";

import type { IssueEvent } from "@/client/api/issues";
import { MetaChip, RelativeTime } from "@/client/components/Metadata";
import { PersonLink } from "@/client/components/PersonLink";
import { watchColumns } from "@/client/components/watch-column";
import { shortAddresses } from "@/client/lib/page-address";

const addressIn = ({ properties }: IssueEvent): string | null => {
  const url = properties["$current_url"];
  return typeof url === "string" && url !== "" ? url : null;
};

const PersonCell = ({
  projectId,
  event,
}: {
  readonly projectId: number;
  readonly event: IssueEvent;
}) =>
  event.person === null ? (
    <MetaChip>
      <UserIcon aria-hidden />
      <span className="truncate">{event.distinct_id}</span>
    </MetaChip>
  ) : (
    <PersonLink
      projectId={projectId}
      personId={event.person.uuid}
      name={event.person.name}
    />
  );

const personColumn = (projectId: number): ColumnDef<IssueEvent> => ({
  id: "person",
  header: "Person",
  meta: { width: "minmax(200px, 1fr)" },
  cell: ({ row: { original } }) => (
    <PersonCell projectId={projectId} event={original} />
  ),
});

const pageColumn = (short: (url: string) => string): ColumnDef<IssueEvent> => ({
  id: "page",
  header: "Page",
  meta: { width: "minmax(160px, 1fr)" },
  cell: ({ row: { original } }) => {
    const url = addressIn(original);
    return url === null ? null : <span title={url}>{short(url)}</span>;
  },
});

export const eventColumns = (
  projectId: number,
  events: readonly IssueEvent[],
  watchable: ReadonlySet<string>,
): ColumnDef<IssueEvent>[] => {
  const urls = events.map((event) => addressIn(event));
  return [
    personColumn(projectId),
    ...(urls.some((url) => url !== null)
      ? [pageColumn(shortAddresses(urls))]
      : []),
    {
      id: "when",
      header: "Occurred",
      meta: { width: "128px", align: "end" },
      cell: ({ row: { original } }) => (
        <RelativeTime iso={original.timestamp} />
      ),
    },
    ...watchColumns<IssueEvent>(
      projectId,
      watchable,
      ({ uuid, properties }) => ({
        session: properties["$session_id"],
        event: uuid,
      }),
    ),
  ];
};
