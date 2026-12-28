import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { Moment } from "@/client/api/recording-activity";
import { outsideTabs } from "@/client/api/recording-activity";
import type { RecordingWindow } from "@/client/api/recordings";
import type {
  ActivityFilter,
  SessionActivity,
} from "@/client/api/use-session-activity";
import { btnClass, Seg } from "@/client/components/optic";
import { QueryState } from "@/client/components/QueryState";
import {
  detailOf,
  KIND_ICONS,
  kindOf,
  newPagesOf,
  titleOf,
} from "@/client/lib/describe-event";
import { playerClock } from "@/client/lib/player-clock";

const ROW_HEIGHT = 32;
const ERROR_HEIGHT = 48;
const ROWS_ABOVE = 10;

const FILTERS = [
  { value: "all", label: "All" },
  { value: "pages", label: "Pages" },
  { value: "clicks", label: "Clicks" },
  { value: "errors", label: "Errors" },
] as const;

const NOTHING: Record<ActivityFilter, string> = {
  all: "No events in this recording.",
  pages: "No page views.",
  clicks: "No clicks.",
  errors: "No errors.",
};

const NOTE = "m-0 p-3 text-xs text-(--o-ink-3)";

const outsideOf = ({ at, seekTo }: Pick<Moment, "at" | "seekTo">): string => {
  if (at < 0) {
    return "Happened before the recording started.";
  }
  return at > seekTo
    ? "Happened after the last thing recorded, so it opens the end."
    : "";
};

const isError = ({ event }: Moment): boolean => kindOf(event) === "error";

const heightOf = (moment: Moment): number =>
  isError(moment) && detailOf(moment.event) !== "" ? ERROR_HEIGHT : ROW_HEIGHT;

const Row = memo(
  ({
    moment,
    current,
    projectId,
    issueId,
    newPage,
    onSeek,
  }: {
    readonly moment: Moment;
    readonly current: boolean;
    readonly projectId: number;
    readonly issueId: string | undefined;
    readonly newPage: string;
    readonly onSeek: (time: number) => void;
  }) => {
    const { event, at, seekTo } = moment;
    const Icon = KIND_ICONS[kindOf(event)];
    const title = titleOf(event);
    const detail = detailOf(event);
    const error = isError(moment);
    const outside = outsideOf({ at, seekTo });
    return (
      <li
        style={{ height: heightOf(moment) }}
        aria-current={current}
        className={cn(
          "flex items-center text-xs hover:bg-(--o-hover)",
          error && "bg-(--o-bad-tint) hover:bg-(--o-bad-tint)",
          current &&
            "bg-(--o-accent-tint) shadow-[inset_2px_0_0_var(--o-accent-line)] hover:bg-(--o-accent-tint)",
        )}
      >
        <button
          type="button"
          title={[title, detail, outside]
            .filter((line) => line !== "")
            .join("\n")}
          className="flex h-full min-w-0 flex-1 cursor-pointer flex-col justify-center px-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--o-focus)"
          onClick={() => {
            onSeek(seekTo);
          }}
        >
          <span className="flex items-center gap-2">
            <span className="w-9 flex-none text-(--o-ink-3) tabular-nums">
              {playerClock(at)}
            </span>
            <Icon
              aria-hidden
              className={cn(
                "size-3.5 flex-none",
                error ? "text-(--o-bad)" : "text-(--o-ink-3)",
              )}
            />
            <span className="min-w-0 truncate text-(--o-ink)">{title}</span>
            <span className="ml-auto min-w-0 shrink-9999 truncate text-(--o-ink-3)">
              {newPage}
            </span>
          </span>
          {error && detail !== "" ? (
            <span className="truncate pl-16.5 text-(--o-ink-2)">{detail}</span>
          ) : null}
        </button>
        {error ? (
          <span className="mr-2 w-(--o-h-sm) flex-none">
            {issueId === undefined ? null : (
              <Link
                to="/project/$projectId/errors/$issueId"
                params={{ projectId, issueId }}
                className={`${btnClass("quiet", "sm")} o-icon-btn`}
                aria-label="Open error"
                title="Open error"
              >
                <ArrowSquareOutIcon aria-hidden />
              </Link>
            )}
          </span>
        ) : null}
      </li>
    );
  },
);

const idOf = ({ event }: Moment): string => `${event.uuid}-${event.event}`;

type Tops = readonly number[];

const topsOf = (moments: readonly Moment[]): Tops => {
  const tops = [0];
  let bottom = 0;
  for (const moment of moments) {
    bottom += heightOf(moment);
    tops.push(bottom);
  }
  return tops;
};

const topOf = (tops: Tops, index: number): number => tops[index] ?? 0;

const rowAt = (tops: Tops, y: number): number =>
  Math.max(
    tops.findLastIndex((top) => top <= y),
    0,
  );

const visibleHeight = (box: HTMLElement, tops: Tops, index: number): number =>
  Math.min(topOf(tops, index + 1), box.scrollTop + box.clientHeight) -
  Math.max(topOf(tops, index), box.scrollTop);

const rowsDrawn = (): number =>
  Math.ceil(window.innerHeight / ROW_HEIGHT) + 2 * ROWS_ABOVE;

const keepFocus = (box: HTMLElement, tops: Tops, from: number) => {
  const row = document.activeElement?.closest("li");
  if (!row || !box.contains(row)) {
    return;
  }
  const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top;
  const index = rowAt(tops, top + box.scrollTop + ROW_HEIGHT / 2);
  if (index < from || index >= from + rowsDrawn()) {
    box.focus({ preventScroll: true });
  }
};

const drawnFrom = (box: HTMLElement, tops: Tops): number => {
  const from = Math.max(rowAt(tops, box.scrollTop) - ROWS_ABOVE, 0);
  keepFocus(box, tops, from);
  return from;
};

const Rows = ({
  moments,
  at,
  projectId,
  issues,
  onSeek,
}: {
  readonly moments: readonly Moment[];
  readonly at: number;
  readonly projectId: number;
  readonly issues: ReadonlyMap<string, string> | undefined;
  readonly onSeek: (time: number) => void;
}) => {
  const [first, setFirst] = useState(0);
  const tops = useMemo(() => topsOf(moments), [moments]);
  const newPages = useMemo(
    () => newPagesOf(moments.map(({ event }) => event)),
    [moments],
  );
  const current = moments.findLastIndex((moment) => moment.seekTo <= at);
  const scroller = useRef<HTMLDivElement>(null);
  const last = useRef(-1);
  useLayoutEffect(() => {
    const box = scroller.current;
    const previous = last.current;
    last.current = current;
    if (box === null || current === -1 || current === previous) {
      return;
    }
    const height = topOf(tops, current + 1) - topOf(tops, current);
    const following = previous === -1 || visibleHeight(box, tops, previous) > 0;
    if (following && visibleHeight(box, tops, current) < height) {
      box.scrollTop = topOf(tops, current) - box.clientHeight / 2;
      setFirst(drawnFrom(box, tops));
    }
  }, [current, tops]);
  const drawn = moments.slice(first, first + rowsDrawn());
  const end = topOf(tops, moments.length);
  return (
    <div
      ref={scroller}
      tabIndex={-1}
      className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--o-focus)"
      onScroll={({ currentTarget }) => {
        setFirst(drawnFrom(currentTarget, tops));
      }}
    >
      <ol
        className="m-0 list-none p-0"
        style={{
          paddingTop: topOf(tops, Math.min(first, moments.length)),
          paddingBottom:
            end - topOf(tops, Math.min(first + drawn.length, moments.length)),
        }}
      >
        {drawn.map((moment, index) => (
          <Row
            key={idOf(moment)}
            moment={moment}
            current={moment.at === moments[current]?.at}
            projectId={projectId}
            issueId={issues?.get(moment.event.uuid)}
            newPage={newPages[first + index] ?? ""}
            onSeek={onSeek}
          />
        ))}
      </ol>
    </div>
  );
};

const plural = (count: number, word: string) =>
  `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

export const RecordingActivity = ({
  projectId,
  windows,
  activity: { query, issues: found, filter, setFilter, placed, moments },
  at,
  hidden,
  onSeek,
}: {
  readonly projectId: number;
  readonly windows: readonly RecordingWindow[];
  readonly activity: SessionActivity;
  readonly at: number;
  readonly hidden: boolean;
  readonly onSeek: (time: number) => void;
}) => (
  <section
    aria-label="Activity"
    className={cn(
      "flex h-80 flex-none flex-col border-t border-(--o-slab-edge) [contain:strict] min-[1200px]:h-auto min-[1200px]:border-t-0",
      hidden
        ? "min-[1200px]:invisible min-[1200px]:w-0"
        : "min-[1200px]:w-90 min-[1200px]:border-l",
    )}
  >
    <div className="grid h-11 flex-none items-center border-b border-(--o-slab-edge) px-3">
      <Seg
        options={FILTERS}
        value={filter}
        onChange={setFilter}
        label="Show"
        size="sm"
      />
    </div>
    <QueryState query={query}>
      {({ events, cut, arriving }) => {
        const elsewhere = outsideTabs(windows, events);
        return (
          <>
            {moments.length === 0 ? (
              <p className={NOTE}>
                {arriving && placed.length === 0
                  ? "No events yet. New ones can take a couple of minutes to arrive."
                  : NOTHING[filter]}
              </p>
            ) : (
              <Rows
                key={filter}
                moments={moments}
                at={at}
                projectId={projectId}
                issues={found?.issues}
                onSeek={onSeek}
              />
            )}
            {cut ? (
              <p className={cn(NOTE, "border-t border-(--o-slab-edge)")}>
                Only the first {events.length.toLocaleString()} events are
                listed.
              </p>
            ) : null}
            {found?.cut === true ? (
              <p className={cn(NOTE, "border-t border-(--o-slab-edge)")}>
                Some errors here don’t link to their page. Find them under
                Errors.
              </p>
            ) : null}
            {elsewhere === 0 ? null : (
              <p className={cn(NOTE, "border-t border-(--o-slab-edge)")}>
                {plural(elsewhere, "more event")} in tabs that weren’t recorded.
              </p>
            )}
          </>
        );
      }}
    </QueryState>
  </section>
);
