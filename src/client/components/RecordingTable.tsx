import { Link } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import type { ReactNode } from "react";

import type { Recording } from "@/client/api/activity";
import { MetaChip, RelativeTime } from "@/client/components/Metadata";
import { RowTitle } from "@/client/components/table/RowTitle";

export const duration = (start: string, end: string): string => {
  const seconds = Math.max(
    Math.floor((Date.parse(end) - Date.parse(start)) / 1000),
    0,
  );
  const minutes = Math.floor(seconds / 60);
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds % 60}s`;
};

export const recordingTitle = (url: string | null): string => {
  if (url === null) {
    return "Recording";
  }
  try {
    const { host, pathname } = new URL(url);
    return pathname === "/" ? host : pathname;
  } catch {
    return url;
  }
};

export const pathOf = (url: string | null): string => {
  if (url === null) {
    return "";
  }
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
};

const plural = (count: number, word: string) =>
  `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

const columnsLedBy = (
  projectId: number,
  titleOf: (recording: Recording) => ReactNode,
): ColumnDef<Recording>[] => [
  {
    id: "recording",
    header: "Recording",
    meta: { width: "minmax(240px, 1fr)" },
    cell: ({ row: { original } }) => (
      <Link
        to="/project/$projectId/recordings/$sessionId"
        params={{ projectId, sessionId: original.session_id }}
        className="oh-row-link"
      >
        {titleOf(original)}
      </Link>
    ),
  },
  {
    id: "errors",
    header: "Console errors",
    meta: { width: "164px" },
    cell: ({ row: { original } }) =>
      original.console_errors > 0 ? (
        <MetaChip status="active">
          {plural(original.console_errors, "console error")}
        </MetaChip>
      ) : null,
  },
  {
    id: "duration",
    header: "Duration",
    meta: { width: "96px", align: "end" },
    cell: ({ row: { original } }) =>
      duration(original.start_time, original.end_time),
  },
  {
    id: "started",
    header: "Started",
    meta: { width: "164px", align: "end" },
    cell: ({ row: { original } }) => <RelativeTime iso={original.start_time} />,
  },
];

export const recordingListColumns = (
  projectId: number,
): ColumnDef<Recording>[] =>
  columnsLedBy(projectId, ({ person, start_url }) => (
    <RowTitle title={person} subtitle={pathOf(start_url)} />
  ));

export const recordingColumns = (
  projectId: number,
  short: (url: string) => string,
): ColumnDef<Recording>[] =>
  columnsLedBy(projectId, ({ start_url }) => (
    <span className="oh-strong" title={start_url ?? undefined}>
      {start_url === null ? "Recording" : short(start_url)}
    </span>
  ));
