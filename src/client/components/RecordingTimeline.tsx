import { cn } from "cn";
import type { CSSProperties } from "react";
import { memo, useMemo } from "react";

import type { Moment } from "@/client/api/recording-activity";
import { detailOf, kindOf, titleOf } from "@/client/lib/describe-event";
import { playerClock } from "@/client/lib/player-clock";

const THUMB = 12;
const APART = 7;
const LISTED = 3;

interface Marker {
  readonly left: number;
  readonly target: Moment;
  readonly moments: readonly Moment[];
}

const isError = ({ event }: Moment): boolean => kindOf(event) === "error";

const markersOf = (
  moments: readonly Moment[],
  total: number,
  width: number,
): readonly Marker[] => {
  const markers: { left: number; target: Moment; moments: Moment[] }[] = [];
  for (const moment of moments) {
    if (moment.at <= total) {
      const left = total === 0 ? 0 : (Math.max(moment.at, 0) / total) * width;
      const last = markers.at(-1);
      if (last !== undefined && left - last.left < APART) {
        last.moments.push(moment);
        if (isError(moment) && !isError(last.target)) {
          last.left = left;
          last.target = moment;
        }
      } else {
        markers.push({ left, target: moment, moments: [moment] });
      }
    }
  }
  return markers;
};

const MarkerButton = ({
  left,
  target,
  moments,
  width,
  onSeek,
}: Marker & {
  readonly width: number;
  readonly onSeek: (time: number) => void;
}) => {
  const listed = [
    target,
    ...moments.filter((moment) => moment !== target),
  ].slice(0, LISTED);
  const more = moments.length - listed.length;
  return (
    <button
      type="button"
      tabIndex={-1}
      style={{ left }}
      className="group absolute inset-y-0 flex w-[7px] -translate-x-1/2 cursor-pointer justify-center"
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={() => {
        onSeek(target.seekTo);
      }}
    >
      <span
        className={cn(
          "h-full w-[3px] rounded-full",
          isError(target)
            ? "bg-(--o-bad)"
            : "bg-(--o-ink-4) group-hover:bg-(--o-ink)",
        )}
      />
      <span
        className={cn(
          "pointer-events-none absolute bottom-full z-10 mb-1.5 hidden w-max max-w-72 flex-col rounded-md bg-(--o-ink) px-3 py-1.5 text-left text-xs text-(--o-slab) group-hover:flex",
          left < width / 2 ? "left-0" : "right-0",
        )}
      >
        {listed.map((moment) => (
          <span key={moment.event.uuid} className="flex gap-2">
            <span className="flex-none tabular-nums opacity-70">
              {playerClock(moment.at)}
            </span>
            <span className="truncate">
              {isError(moment) ? detailOf(moment.event) : titleOf(moment.event)}
            </span>
          </span>
        ))}
        {more === 0 ? null : (
          <span className="opacity-70">and {more.toLocaleString()} more</span>
        )}
      </span>
    </button>
  );
};

const Markers = memo(
  ({
    moments,
    total,
    width,
    onSeek,
  }: {
    readonly moments: readonly Moment[];
    readonly total: number;
    readonly width: number;
    readonly onSeek: (time: number) => void;
  }) => {
    const markers = useMemo(
      () => markersOf(moments, total, width),
      [moments, total, width],
    );
    return (
      <div
        aria-hidden
        data-testid="recording-markers"
        className="relative mx-1.5 h-3"
      >
        {markers.map((marker) => (
          <MarkerButton
            key={marker.left}
            {...marker}
            width={width}
            onSeek={onSeek}
          />
        ))}
      </div>
    );
  },
);

export const RecordingTimeline = ({
  moments,
  at,
  total,
  width,
  disabled,
  onSeek,
}: {
  readonly moments: readonly Moment[];
  readonly at: number;
  readonly total: number;
  readonly width: number;
  readonly disabled: boolean;
  readonly onSeek: (time: number) => void;
}) => {
  const played: CSSProperties & Record<"--played", string> = {
    "--played": `${total === 0 ? 0 : (Math.min(at, total) / total) * 100}%`,
  };
  return (
    <div className="flex flex-col gap-1.5">
      <Markers
        moments={moments}
        total={total}
        width={Math.max(width - THUMB, 0)}
        onSeek={onSeek}
      />
      <input
        type="range"
        aria-label="Seek"
        min={0}
        max={Math.max(total, 1)}
        step={100}
        value={Math.min(at, total)}
        disabled={disabled}
        style={played}
        className="h-1.5 w-full min-w-0 cursor-pointer appearance-none rounded-full bg-[linear-gradient(to_right,var(--o-accent)_var(--played),var(--o-line-2)_var(--played))] disabled:cursor-default [&::-moz-range-thumb]:size-3 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-(--o-accent) [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-(--o-accent)"
        onChange={(event) => {
          onSeek(Number(event.target.value));
        }}
      />
    </div>
  );
};
