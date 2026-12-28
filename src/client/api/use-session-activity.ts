import { useMemo, useState } from "react";

import type { EventKind } from "@/client/lib/describe-event";
import { kindOf } from "@/client/lib/describe-event";

import {
  activityAtom,
  activityIssuesAtom,
  placedIn,
} from "./recording-activity.ts";
import type { RecordingWindow } from "./recordings.ts";
import { dataOf, useResult } from "./use-result.ts";

export type ActivityFilter = "all" | "pages" | "clicks" | "errors";

const SHOWN: Record<ActivityFilter, EventKind | null> = {
  all: null,
  pages: "page",
  clicks: "click",
  errors: "error",
};

export const useSessionActivity = (
  recording: { readonly projectId: number; readonly sessionId: string },
  windows: readonly RecordingWindow[],
  tab: RecordingWindow,
) => {
  const query = useResult(activityAtom(recording));
  const issues = dataOf(useResult(activityIssuesAtom(recording)));
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const loaded = dataOf(query);
  const placed = useMemo(
    () => (loaded === undefined ? [] : placedIn(tab, windows, loaded)),
    [tab, windows, loaded],
  );
  const moments = useMemo(() => {
    const kind = SHOWN[filter];
    return kind === null
      ? placed
      : placed.filter(({ event }) => kindOf(event) === kind);
  }, [placed, filter]);
  return { query, issues, filter, setFilter, placed, moments };
};

export type SessionActivity = ReturnType<typeof useSessionActivity>;
