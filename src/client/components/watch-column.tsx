import { PlayIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import { cn } from "cn";

import { CHIP } from "@/client/components/Metadata";

export const NO_SESSIONS: ReadonlySet<string> = new Set();

export const watchColumns = <Row,>(
  projectId: number,
  watchable: ReadonlySet<string>,
  momentOf: (row: Row) => {
    readonly session: unknown;
    readonly event: string;
  },
): ColumnDef<Row>[] =>
  watchable.size === 0
    ? []
    : [
        {
          id: "recording",
          header: () => <span className="sr-only">Recording</span>,
          meta: { width: "104px", align: "end" },
          cell: ({ row: { original } }) => {
            const { session, event } = momentOf(original);
            return typeof session === "string" && watchable.has(session) ? (
              <Link
                to="/project/$projectId/recordings/$sessionId"
                params={{ projectId, sessionId: session }}
                search={{ event }}
                className={cn(
                  CHIP,
                  "oh-watch bg-(--o-fill) text-(--o-ink) hover:bg-(--o-nav-on) focus-visible:outline-2 focus-visible:outline-(--o-focus)",
                )}
              >
                <PlayIcon aria-hidden weight="fill" />
                <span>Watch</span>
              </Link>
            ) : null;
          },
        },
      ];
