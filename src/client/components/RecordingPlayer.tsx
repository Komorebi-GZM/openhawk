import {
  BrowserIcon,
  CornersInIcon,
  CornersOutIcon,
  PauseIcon,
  PlayIcon,
  SidebarSimpleIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import type { Replayer } from "@rrweb/replay";
import { cn } from "cn";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { RecordingWindow, RrwebEvent } from "@/client/api/recordings";
import { navigationsOf, pageAt } from "@/client/api/recordings";
import { useSessionActivity } from "@/client/api/use-session-activity";
import { btnClass, SectionMessage, Seg } from "@/client/components/optic";
import { RecordingActivity } from "@/client/components/RecordingActivity";
import { RecordingTimeline } from "@/client/components/RecordingTimeline";
import { playerClock } from "@/client/lib/player-clock";
import { useShortcuts } from "@/client/lib/player-shortcuts";

const SKIP_MS = 5000;
const CONTROLS_PADDING = 24;
const ICON_BUTTON = `${btnClass("quiet", "sm")} o-icon-btn`;
const SPEEDS = [
  { value: "1", label: "1x" },
  { value: "2", label: "2x" },
  { value: "4", label: "4x" },
  { value: "8", label: "8x" },
] as const;
type Speed = (typeof SPEEDS)[number]["value"];

interface Viewport {
  readonly width: number;
  readonly height: number;
}

export const replayModule = () => import("@rrweb/replay");

const create = (
  element: HTMLElement,
  events: readonly RrwebEvent[],
  onReady: (replayer: Replayer | null) => void,
  onFail: (message: string, error: unknown) => void,
) => {
  let created: Replayer | null = null;
  let gone = false;
  const fail = (message: string) => (error: unknown) => {
    if (!gone) {
      onFail(message, error);
    }
  };
  replayModule()
    .then(({ Replayer: Make }) => {
      if (gone) {
        return;
      }
      created = new Make([...events], {
        root: element,
        skipInactive: true,
        showWarning: false,
        mouseTail: false,
        useVirtualDom: false,
      });
      onReady(created);
    }, fail("The player couldn't load. Reload the page to try again."))
    .catch(fail("This recording can't play."));
  return () => {
    gone = true;
    created?.destroy();
    element.replaceChildren();
    onReady(null);
  };
};

const showAt = (replayer: Replayer, time: number) => {
  replayer.pause(time + 1);
};

const listen = (
  replayer: Replayer,
  from: number,
  onViewport: (viewport: Viewport) => void,
  onFinish: () => void,
) => {
  const onResize = (size: unknown) => {
    if (
      typeof size === "object" &&
      size !== null &&
      "width" in size &&
      "height" in size &&
      typeof size.width === "number" &&
      typeof size.height === "number"
    ) {
      onViewport({ width: size.width, height: size.height });
    }
  };
  replayer.iframe.title = "Recording";
  replayer.on("resize", onResize);
  replayer.on("finish", onFinish);
  showAt(replayer, from);
  onResize({
    width: Number(replayer.iframe.width),
    height: Number(replayer.iframe.height),
  });
  return () => {
    replayer.off("resize", onResize);
    replayer.off("finish", onFinish);
  };
};

const useReplayer = (
  stage: React.RefObject<HTMLDivElement | null>,
  events: readonly RrwebEvent[],
) => {
  const [replayer, setReplayer] = useState<Replayer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    const element = stage.current;
    return element === null
      ? undefined
      : create(element, events, setReplayer, (message, error) => {
          setFailed(message);
          reportError(error);
        });
  }, [stage, events]);
  return { replayer, failed };
};

const follow = (replayer: Replayer, onTime: (time: number) => void) => {
  let frameId = 0;
  const tick = () => {
    onTime(replayer.getCurrentTime());
    frameId = requestAnimationFrame(tick);
  };
  frameId = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(frameId);
  };
};

const measure = (element: HTMLElement, onSize: (size: Viewport) => void) => {
  const observer = new ResizeObserver(([entry]) => {
    if (entry !== undefined) {
      onSize({
        width: entry.contentRect.width,
        height: entry.contentRect.height,
      });
    }
  });
  observer.observe(element);
  return () => {
    observer.disconnect();
  };
};

export const RecordingPlayer = ({
  projectId,
  sessionId,
  windows,
  tab,
  openAt,
  picker,
}: {
  readonly projectId: number;
  readonly sessionId: string;
  readonly windows: readonly RecordingWindow[];
  readonly tab: RecordingWindow;
  readonly openAt: string | undefined;
  readonly picker: ReactNode;
}) => {
  const { events } = tab;
  const shell = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const { replayer, failed } = useReplayer(stage, events);
  const activity = useSessionActivity({ projectId, sessionId }, windows, tab);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const sought = useRef(0);
  const opened = useRef(false);
  const [speed, setSpeed] = useState<Speed>("1");
  const [fullscreen, setFullscreen] = useState(false);
  const [list, setList] = useState<"shown" | "hidden">("shown");
  const [viewport, setViewport] = useState<Viewport | null>(null);
  const [box, setBox] = useState<Viewport | null>(null);
  const total = replayer?.getMetaData().totalTime ?? 0;
  const start = replayer?.getMetaData().startTime ?? events[0]?.timestamp ?? 0;
  const navigations = useMemo(() => navigationsOf(events), [events]);
  const page = pageAt(navigations, start + at);

  useEffect(
    () =>
      replayer === null
        ? undefined
        : listen(replayer, sought.current, setViewport, () => {
            setPlaying(false);
            setAt(replayer.getMetaData().totalTime);
          }),
    [replayer],
  );

  useEffect(
    () =>
      replayer === null || !playing
        ? undefined
        : follow(replayer, (time) => {
            setAt(time);
          }),
    [replayer, playing],
  );

  useEffect(() => {
    replayer?.setConfig({ speed: Number(speed) });
  }, [replayer, speed]);

  useEffect(() => {
    const element = frame.current;
    return element === null ? undefined : measure(element, setBox);
  }, []);

  useEffect(() => {
    const onChange = () => {
      setFullscreen(document.fullscreenElement === shell.current);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
    };
  }, []);

  const scale =
    viewport === null || box === null
      ? 1
      : Math.min(box.width / viewport.width, box.height / viewport.height, 1);

  const toggle = () => {
    if (replayer === null) {
      return;
    }
    if (playing) {
      replayer.pause();
      setPlaying(false);
      return;
    }
    replayer.play(at >= total ? 0 : at);
    setPlaying(true);
  };

  const seek = useCallback(
    (time: number) => {
      opened.current = true;
      sought.current = time;
      setAt(time);
      if (replayer === null) {
        return;
      }
      if (playing) {
        replayer.play(time);
      } else {
        showAt(replayer, time);
      }
    },
    [replayer, playing],
  );

  const target = activity.placed.find(({ event }) => event.uuid === openAt);
  useEffect(() => {
    if (replayer !== null && target !== undefined && !opened.current) {
      seek(target.seekTo);
    }
  }, [replayer, seek, target]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement === null) {
      void shell.current?.requestFullscreen();
    } else {
      void document.exitFullscreen();
    }
  };

  useShortcuts((shortcut) => {
    if (shortcut === "toggle") {
      toggle();
    } else if (shortcut === "fullscreen") {
      toggleFullscreen();
    } else {
      seek(
        Math.min(
          Math.max(at + (shortcut === "back" ? -SKIP_MS : SKIP_MS), 0),
          total,
        ),
      );
    }
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col min-[1200px]:flex-row">
      <div
        ref={shell}
        data-testid="recording-player"
        data-fullscreen={fullscreen}
        className="flex min-w-0 flex-1 flex-col bg-(--o-slab) data-[fullscreen=true]:h-full min-[521px]:min-h-96 min-[1200px]:min-h-0"
      >
        <div className="flex h-11 flex-none items-center gap-2 border-b border-(--o-slab-edge) px-3 text-xs text-(--o-ink-2)">
          {page === null ? null : (
            <>
              <BrowserIcon aria-hidden className="size-3.5 flex-none" />
              <span className="truncate" title={page}>
                {page}
              </span>
            </>
          )}
          {fullscreen ? null : (
            <span className="ml-auto flex-none">{picker}</span>
          )}
        </div>
        <div
          ref={frame}
          data-testid="replay-frame"
          className={cn(
            "relative overflow-hidden bg-(--o-well)",
            fullscreen
              ? "flex-1"
              : "h-120 max-h-[75vw] min-[521px]:h-auto min-[521px]:max-h-none min-[521px]:min-h-0 min-[521px]:flex-1",
          )}
        >
          <div
            className="absolute top-1/2 left-1/2"
            style={{
              width: viewport?.width,
              height: viewport?.height,
              transform: `translate(-50%, -50%) scale(${scale})`,
            }}
          >
            <div ref={stage} className="recording-stage bg-white" />
          </div>
          {failed === null ? null : (
            <div className="absolute inset-0 grid place-items-center">
              <SectionMessage
                icon={WarningCircleIcon}
                tone="bad"
                title={failed}
              />
            </div>
          )}
        </div>
        <div className="flex flex-none flex-col gap-2 border-t border-(--o-slab-edge) px-3 pt-2 pb-2">
          <RecordingTimeline
            moments={activity.moments}
            at={at}
            total={total}
            width={(box?.width ?? 0) - CONTROLS_PADDING}
            disabled={replayer === null}
            onSeek={seek}
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={ICON_BUTTON}
              aria-label={playing ? "Pause" : "Play"}
              disabled={replayer === null}
              onClick={toggle}
            >
              {playing ? <PauseIcon aria-hidden /> : <PlayIcon aria-hidden />}
            </button>
            <span className="mr-auto text-xs whitespace-nowrap text-(--o-ink-2) tabular-nums">
              {playerClock(at)} / {playerClock(total)}
            </span>
            <Seg
              options={SPEEDS}
              value={speed}
              onChange={setSpeed}
              label="Speed"
              size="sm"
            />
            <button
              type="button"
              className={cn(
                ICON_BUTTON,
                fullscreen ? "hidden!" : "max-[1199px]:hidden!",
              )}
              aria-label={list === "shown" ? "Hide activity" : "Show activity"}
              onClick={() => {
                setList(list === "shown" ? "hidden" : "shown");
              }}
            >
              <SidebarSimpleIcon aria-hidden mirrored />
            </button>
            <button
              type="button"
              className={ICON_BUTTON}
              aria-label={fullscreen ? "Exit full screen" : "Full screen"}
              onClick={toggleFullscreen}
            >
              {fullscreen ? (
                <CornersInIcon aria-hidden />
              ) : (
                <CornersOutIcon aria-hidden />
              )}
            </button>
          </div>
        </div>
      </div>
      <RecordingActivity
        projectId={projectId}
        windows={windows}
        activity={activity}
        at={at}
        hidden={list === "hidden"}
        onSeek={seek}
      />
    </div>
  );
};
