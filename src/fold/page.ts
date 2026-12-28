import type { PropertyTypeNote } from "../property-types/notes.ts";
import type { Position } from "../server/storage/basin-page.ts";

export type Props = Readonly<Record<string, unknown>>;

export interface PropertyOps {
  readonly set: Props;
  readonly set_once: Props;
  readonly unset: readonly string[];
}

export interface FoldEvent {
  readonly pos: number;
  readonly uuid: string;
  readonly event: string;
  readonly distinct_id: string;
  readonly ts: string;
  readonly utc_day: number;
  readonly again?: true;
  readonly received_at: string;
  readonly projectable: boolean;
  readonly merge_source?: string;
  readonly allow_identified?: boolean;
  readonly makes_person?: true;
  readonly ops?: PropertyOps | null;
  readonly fingerprint?: string;
  readonly issue_name?: string | undefined;
  readonly issue_description?: string | undefined;
  readonly severity?: string | null | undefined;
  readonly group_types?: readonly string[];
  readonly group_type?: string;
  readonly group_key?: string;
  readonly group_set?: Props;
  readonly chunk_refs?: readonly string[];
  readonly property_types?: readonly PropertyTypeNote[];
}

export interface BlockCounts {
  readonly click_count: number;
  readonly keypress_count: number;
  readonly mouse_activity_count: number;
  readonly console_log_count: number;
  readonly console_warn_count: number;
  readonly console_error_count: number;
  readonly active_milliseconds: number;
  readonly event_count: number;
}

export interface SnapshotRow extends BlockCounts {
  readonly uuid: string;
  readonly start_time: string;
  readonly device_time: string;
  readonly session_first: string;
  readonly session_last: string;
}

export interface BlockRow {
  readonly session_id: string;
  readonly uuid: string;
  readonly object_key: string;
  readonly first_url: string | null;
  readonly size: number;
  readonly snapshot_source: string;
  readonly snapshot_library: string;
  readonly clock_error_minutes: number;
  readonly snapshots: readonly SnapshotRow[];
}

interface BlockHead {
  readonly pos: number;
  readonly distinct_id: string;
  readonly received_at: string;
}

export type DecodedBlock = BlockHead & BlockRow & { readonly decoded: true };

export type FoldBlock =
  | DecodedBlock
  | (BlockHead & {
      readonly decoded: false;
      readonly session_id: string | null;
    });

export interface ProjectRows {
  readonly id: number;
  readonly rows: number;
  readonly captured: readonly FoldEvent[];
  readonly blocks: readonly FoldBlock[];
  readonly cleanup: readonly string[];
}

interface UnreadableProject {
  readonly id: number;
  readonly rows: number;
  readonly error: string;
  readonly blocks: readonly FoldBlock[];
  readonly cleanup: readonly string[];
}

export interface PageLanes {
  readonly lane?: number;
  readonly skipped?: readonly number[];
  readonly opens?: readonly number[];
}

export interface FoldPage extends PageLanes {
  readonly cursor: number;
  readonly expected: Position | null;
  readonly next: Position;
  readonly test_id: string;
  readonly projects: readonly (ProjectRows | UnreadableProject)[];
  readonly set_aside?: { readonly span: unknown };
}

const withEachListOnce = (events: readonly FoldEvent[]) => {
  const firsts = new Map<FoldEvent["property_types"], number>();
  return events.map(({ property_types: list, ...event }) => {
    if (list === undefined) {
      return event;
    }
    const first = firsts.get(list);
    if (first !== undefined) {
      return { ...event, types_of: first };
    }
    firsts.set(list, event.pos);
    return { ...event, property_types: list };
  });
};

export const pageJson = (page: FoldPage) =>
  JSON.stringify({
    ...page,
    projects: page.projects.map((project) =>
      "captured" in project
        ? { ...project, captured: withEachListOnce(project.captured) }
        : project,
    ),
  });

export const recordingsOf = (
  { projects }: FoldPage,
  projectIds: readonly number[],
) => {
  const quarantined = projects.filter(({ id }) => projectIds.includes(id));
  return {
    cleanup: quarantined.flatMap(({ id: projectId, cleanup }) =>
      cleanup.map((sessionId) => ({ projectId, sessionId })),
    ),
    blocks: quarantined.flatMap(({ id: projectId, blocks }) =>
      blocks.flatMap(({ session_id: sessionId, distinct_id, received_at }) =>
        sessionId === null
          ? []
          : [
              {
                projectId,
                sessionId,
                distinctId: distinct_id,
                receivedAt: received_at,
              },
            ],
      ),
    ),
  };
};

export type SetAsideRecordings = ReturnType<typeof recordingsOf>;
