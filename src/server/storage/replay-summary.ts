import { Predicate } from "effect";

import { storableText } from "../../db/pg.ts";

interface BlockEvent {
  readonly data: unknown;
  readonly time: number | undefined;
}

export interface BlockSummary {
  readonly startMs: number | undefined;
  readonly endMs: number | undefined;
  readonly firstUrl: string | null;
  readonly clickCount: number;
  readonly keypressCount: number;
  readonly mouseActivityCount: number;
  readonly consoleLogCount: number;
  readonly consoleWarnCount: number;
  readonly consoleErrorCount: number;
  readonly activeMilliseconds: number;
  readonly eventCount: number;
}

const INCREMENTAL_SNAPSHOT = 3;
const CUSTOM = 5;
const PLUGIN = 6;

const MOUSE_MOVE = 1;
const MOUSE_INTERACTION = 2;
const SCROLL = 3;
const VIEWPORT_RESIZE = 4;
const INPUT = 5;
const TOUCH_MOVE = 6;
const MEDIA_INTERACTION = 7;
const DRAG = 12;

const CLICK_TYPES = new Set([2, 4, 9, 3]);
const MOUSE_ACTIVITY_SOURCES = new Set([
  MOUSE_INTERACTION,
  MOUSE_MOVE,
  TOUCH_MOVE,
]);
const ACTIVE_SOURCES = new Set([
  MOUSE_MOVE,
  MOUSE_INTERACTION,
  SCROLL,
  VIEWPORT_RESIZE,
  INPUT,
  TOUCH_MOVE,
  MEDIA_INTERACTION,
  DRAG,
]);

const ACTIVITY_THRESHOLD_MS = 5000;
const MAX_URL_LENGTH = 4 * 1024;
const END_OF_YEAR_9999_MS = 253_402_300_799_999;

type ConsoleLevel = "info" | "warn" | "error";
const CONSOLE_LEVELS: ReadonlyMap<unknown, ConsoleLevel> = new Map([
  ["warn", "warn"],
  ["countReset", "warn"],
  ["error", "error"],
  ["assert", "error"],
]);

const field = (value: unknown, key: string): unknown =>
  Predicate.isObjectOrArray(value)
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;

const trimmed = (value: unknown): string | undefined => {
  if (typeof value !== "string") {
    return undefined;
  }
  const text = value.trim();
  return text === "" ? undefined : text;
};

const incrementalSource = (event: unknown): number => {
  const source = field(field(event, "data"), "source");
  return field(event, "type") === INCREMENTAL_SNAPSHOT &&
    typeof source === "number"
    ? source
    : -1;
};

export const isClick = (event: unknown): boolean => {
  const kind = field(field(event, "data"), "type");
  return (
    incrementalSource(event) === MOUSE_INTERACTION &&
    typeof kind === "number" &&
    CLICK_TYPES.has(kind)
  );
};

export const isKeypress = (event: unknown): boolean =>
  incrementalSource(event) === INPUT;

export const isMouseActivity = (event: unknown): boolean =>
  MOUSE_ACTIVITY_SOURCES.has(incrementalSource(event));

export const isActive = (event: unknown): boolean =>
  ACTIVE_SOURCES.has(incrementalSource(event));

export const hrefFrom = (event: unknown): string | undefined => {
  const data = field(event, "data");
  if (field(event, "type") === CUSTOM && field(data, "tag") === "$json_ld") {
    return undefined;
  }
  return (
    trimmed(field(data, "href")) ??
    trimmed(field(field(data, "payload"), "href"))
  );
};

export const consoleLevel = (event: unknown): ConsoleLevel | undefined => {
  const data = field(event, "data");
  if (
    field(event, "type") !== PLUGIN ||
    field(data, "plugin") !== "rrweb/console@1"
  ) {
    return undefined;
  }
  const level = field(field(data, "payload"), "level");
  return CONSOLE_LEVELS.get(level) ?? "info";
};

interface ActivityEvent {
  readonly time: number;
  readonly active: boolean;
}

const activeShares = <Owner>(
  events: readonly (ActivityEvent & { readonly owner: Owner })[],
): ReadonlyMap<Owner, number> => {
  const shares = new Map<Owner, number>();
  let segment: { start: number; active: boolean; length: number } | undefined;
  let lastActive = 0;
  let total = 0;
  for (const { time, active, owner } of events.toSorted(
    (left, right) => left.time - right.time,
  )) {
    if (
      segment === undefined ||
      (active && !segment.active) ||
      (segment.active && lastActive + ACTIVITY_THRESHOLD_MS < time)
    ) {
      segment = { start: time, active, length: 0 };
    }
    lastActive = active ? time : lastActive;
    if (segment.active) {
      const length = Math.max(1, time - segment.start);
      const before = Math.floor(total);
      total += length - segment.length;
      segment.length = length;
      shares.set(owner, (shares.get(owner) ?? 0) + Math.floor(total) - before);
    }
  }
  return shares;
};

export const activeMilliseconds = (events: readonly ActivityEvent[]): number =>
  activeShares(events.map((event) => ({ ...event, owner: "all" }))).get(
    "all",
  ) ?? 0;

const hasStorableTime = <Event extends BlockEvent>(
  event: Event,
): event is Event & { readonly time: number } =>
  event.time !== undefined &&
  event.time > 0 &&
  event.time <= END_OF_YEAR_9999_MS;

export const summarizeBlock = (events: readonly BlockEvent[]): BlockSummary => {
  const timed = events.filter((event) => hasStorableTime(event));
  let startMs: number | undefined;
  let endMs: number | undefined;
  let firstUrl: string | null = null;
  const counts = {
    click: 0,
    keypress: 0,
    mouse: 0,
    info: 0,
    warn: 0,
    error: 0,
  };
  for (const { data, time } of timed) {
    startMs = startMs === undefined || time < startMs ? time : startMs;
    endMs = endMs === undefined || time > endMs ? time : endMs;
    const url = hrefFrom(data);
    if (firstUrl === null && url !== undefined) {
      firstUrl = storableText(url.slice(0, MAX_URL_LENGTH));
    }
    counts.click += Number(isClick(data));
    counts.keypress += Number(isKeypress(data));
    counts.mouse += Number(isMouseActivity(data));
    const level = consoleLevel(data);
    if (level !== undefined) {
      counts[level] += 1;
    }
  }
  return {
    startMs,
    endMs,
    firstUrl,
    clickCount: counts.click,
    keypressCount: counts.keypress,
    mouseActivityCount: counts.mouse,
    consoleLogCount: counts.info,
    consoleWarnCount: counts.warn,
    consoleErrorCount: counts.error,
    activeMilliseconds: activeMilliseconds(
      timed.map(({ data, time }) => ({ time, active: isActive(data) })),
    ),
    eventCount: timed.length,
  };
};

export const summarizeSnapshots = <Owner>(
  events: readonly (BlockEvent & { readonly owner: Owner })[],
): ReadonlyMap<Owner, BlockSummary> => {
  const active = activeShares(
    events
      .filter((event) => hasStorableTime(event))
      .map(({ data, time, owner }) => ({
        time,
        owner,
        active: isActive(data),
      })),
  );
  return new Map(
    Array.from(
      Map.groupBy(events, ({ owner }) => owner),
      ([owner, own]) => [
        owner,
        { ...summarizeBlock(own), activeMilliseconds: active.get(owner) ?? 0 },
      ],
    ),
  );
};
