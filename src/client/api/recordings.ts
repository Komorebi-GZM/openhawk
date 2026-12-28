import type { Replayer } from "@rrweb/replay";
import { Data, Effect, Option, Schema } from "effect";
import { strToU8 } from "fflate";

import { hideReferrer, separateStyleTexts } from "@/client/lib/hide-referrer";
import { drawMobile } from "@/client/lib/mobile-replay";
import { onOneClock } from "@/client/lib/one-clock";
import type { FrameClock } from "@/client/lib/one-clock";
import { CLOCK_ERROR } from "@/shared/recording-clock";

import { api, queryFamily } from "./atoms.ts";
import { Budget, gunzipText, RecordingTooLarge } from "./recording-gunzip.ts";
import type { Api } from "./request.ts";
import { statusOf } from "./request.ts";

export type RrwebEvent = Exclude<
  ConstructorParameters<typeof Replayer>[0][number],
  string
>;

const RawEvent = Schema.StructWithRest(
  Schema.Struct({
    type: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })),
    timestamp: Schema.Number,
    data: Schema.Unknown,
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
type RawEvent = typeof RawEvent.Type;

const isRawEvent = Schema.is(RawEvent);

const isRrwebEvent = (value: unknown): value is RrwebEvent => isRawEvent(value);

const Line = Schema.Tuple([Schema.String, Schema.Unknown]);
const decodeLine = Schema.decodeUnknownOption(Line);

interface OfRecording {
  readonly projectId: number;
  readonly sessionId: string;
}

export const recordingAtom = queryFamily(
  ({ projectId, sessionId }: OfRecording) =>
    api((client) =>
      client.projects.getRecording({
        params: { project_id: String(projectId), id: sessionId },
      }),
    ),
);

const FULL_SNAPSHOT = 2;
const INCREMENTAL_SNAPSHOT = 3;
const MUTATION = 0;
const STYLE_SHEET_RULE = 8;

class RecordingDamaged extends Data.TaggedError("RecordingDamaged")<{
  readonly cause: unknown;
}> {
  public override readonly message =
    "This recording is damaged and can't be played.";
}

const unplayable = (cause: unknown) =>
  cause instanceof RecordingTooLarge ? cause : new RecordingDamaged({ cause });

const gunzipJson = (value: unknown, budget: Budget): unknown => {
  if (typeof value !== "string") {
    return value;
  }
  const parsed: unknown = JSON.parse(gunzipText(strToU8(value, true), budget));
  return parsed;
};

const Fields = Schema.Record(Schema.String, Schema.Unknown);
const decodeFields = Schema.decodeUnknownSync(Fields);
const fieldsOf = Schema.decodeUnknownOption(Fields);

const decompressFields = (
  data: unknown,
  fields: readonly string[],
  budget: Budget,
) => {
  const record = decodeFields(data);
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      fields.includes(key) ? gunzipJson(value, budget) : value,
    ]),
  );
};

const decompressEvent = (
  event: RawEvent,
  budget: Budget = new Budget(),
): RawEvent => {
  if (event["cv"] === undefined) {
    return event;
  }
  if (event.type === FULL_SNAPSHOT) {
    return { ...event, data: gunzipJson(event.data, budget) };
  }
  if (event.type !== INCREMENTAL_SNAPSHOT) {
    return event;
  }
  const kind = fieldsOf(event.data).pipe(
    Option.map((fields) => fields["source"]),
    Option.getOrUndefined,
  );
  if (kind === MUTATION) {
    return {
      ...event,
      data: decompressFields(
        event.data,
        ["adds", "removes", "texts", "attributes"],
        budget,
      ),
    };
  }
  if (kind === STYLE_SHEET_RULE) {
    return {
      ...event,
      data: decompressFields(event.data, ["adds", "removes"], budget),
    };
  }
  return event;
};

export interface WindowEvent {
  readonly windowId: string;
  readonly clockError: number;
  readonly event: RrwebEvent;
}

export interface RecordingWindow {
  readonly id: string;
  readonly events: readonly RrwebEvent[];
  readonly correctedBy: number;
  readonly clocks: readonly FrameClock[];
}

const FULL_SNAPSHOT_TYPE = 2;

// https://github.com/rrweb-io/rrweb/blob/master/packages/rrweb/src/replay/index.ts
const MIN_EVENTS = 2;

const isFullSnapshot = (type: number): boolean => type === FULL_SNAPSHOT_TYPE;

const META_TYPE = 4;
const CUSTOM_TYPE = 5;
const PAGEVIEW_TAG = "$pageview";

const MetaHref = Schema.Struct({ href: Schema.NonEmptyString });
const PageviewHref = Schema.Struct({
  tag: Schema.Literal(PAGEVIEW_TAG),
  payload: MetaHref,
});
const decodeMetaHref = Schema.decodeUnknownOption(MetaHref);
const decodePageviewHref = Schema.decodeUnknownOption(PageviewHref);

export interface Navigation {
  readonly timestamp: number;
  readonly href: string;
}

const hrefOf = (event: RrwebEvent): Option.Option<string> => {
  const type: number = event.type;
  if (type === META_TYPE) {
    return Option.map(decodeMetaHref(event.data), ({ href }) => href);
  }
  if (type === CUSTOM_TYPE) {
    return Option.map(
      decodePageviewHref(event.data),
      ({ payload }) => payload.href,
    );
  }
  return Option.none();
};

export const navigationsOf = (
  events: readonly RrwebEvent[],
): readonly Navigation[] =>
  events.flatMap((event) =>
    Option.match(hrefOf(event), {
      onNone: () => [],
      onSome: (href) => [{ timestamp: event.timestamp, href }],
    }),
  );

export const pageAt = (
  navigations: readonly Navigation[],
  timestamp: number,
): string | null =>
  navigations.findLast((navigation) => navigation.timestamp <= timestamp)
    ?.href ?? null;

const withoutRepeats = (
  events: readonly RrwebEvent[],
): readonly RrwebEvent[] => {
  const seen = new Set<string>();
  return events.filter(({ timestamp }, index) => {
    const isSameTime = events[index - 1]?.timestamp === timestamp;
    if (!isSameTime) {
      seen.clear();
    }
    if (!isSameTime && events[index + 1]?.timestamp !== timestamp) {
      return true;
    }
    const text = JSON.stringify(events[index]);
    const isRepeat = seen.has(text);
    seen.add(text);
    return !isRepeat;
  });
};

export const byWindow = (
  stored: readonly WindowEvent[],
): readonly RecordingWindow[] => {
  const { events, correctedBy, clocks } = onOneClock(stored);
  const windows = new Map<string, RrwebEvent[]>();
  for (const { windowId, event } of events) {
    const list = windows.get(windowId);
    if (list === undefined) {
      windows.set(windowId, [event]);
    } else {
      list.push(event);
    }
  }
  return [...windows]
    .map(([id, list]) => {
      const played = withoutRepeats(
        list.toSorted((left, right) => left.timestamp - right.timestamp),
      );
      separateStyleTexts(played);
      return {
        id,
        correctedBy,
        clocks,
        events: drawMobile(played).filter((event) => isRrwebEvent(event)),
      };
    })
    .filter(
      ({ events: list }) =>
        list.length >= MIN_EVENTS &&
        list.some(({ type }) => isFullSnapshot(type)),
    )
    .toSorted(
      (left, right) =>
        (left.events[0]?.timestamp ?? 0) - (right.events[0]?.timestamp ?? 0),
    );
};

export const parseBlock = (
  text: string,
  budget: Budget = new Budget(),
): WindowEvent[] =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      const parsed = decodeLine(JSON.parse(line));
      if (Option.isNone(parsed)) {
        return [];
      }
      const [windowId, raw] = parsed.value;
      if (!isRawEvent(raw)) {
        return [];
      }
      const { [CLOCK_ERROR]: error, ...event } = decompressEvent(raw, budget);
      hideReferrer(event.data);
      const clockError = typeof error === "number" ? error : 0;
      return isRrwebEvent(event) ? [{ windowId, clockError, event }] : [];
    });

const BLOCKS_PER_REQUEST = 10;
const SNAPSHOT_FRESH = "1 minute";
const BAD_REQUEST = 400;
const CONFLICT = 409;
const LISTINGS = 3;

class RecordingNotLoaded extends Data.TaggedError("RecordingNotLoaded")<{
  readonly status?: number;
}> {
  public override readonly message = "The recording didn't load.";
}

const snapshots = (
  projectId: number,
  sessionId: string,
  query: {
    readonly source?: string;
    readonly start_blob_key?: string;
    readonly end_blob_key?: string;
    readonly sources_version?: string;
  },
) =>
  api((client) =>
    client.projects.getRecordingSnapshots({
      params: { project_id: String(projectId), id: sessionId },
      query,
    }),
  );

const blockText = (
  projectId: number,
  sessionId: string,
  range: {
    readonly first: number;
    readonly last: number;
    readonly version: string;
  },
): Effect.Effect<string, unknown, Api> =>
  snapshots(projectId, sessionId, {
    source: "blob_v2",
    start_blob_key: String(range.first),
    end_blob_key: String(range.last),
    sources_version: range.version,
  }).pipe(
    Effect.mapError((error: unknown) => {
      const status = statusOf(error);
      return status === undefined ? error : new RecordingNotLoaded({ status });
    }),
    Effect.flatMap((blocks) =>
      typeof blocks === "string"
        ? Effect.succeed(blocks)
        : Effect.fail(new RecordingNotLoaded({})),
    ),
  );

const isBadRequest = (error: unknown): boolean =>
  error instanceof RecordingNotLoaded && error.status === BAD_REQUEST;

const isConflict = (error: unknown): boolean =>
  error instanceof RecordingNotLoaded && error.status === CONFLICT;

const loadListedSnapshots = (
  projectId: number,
  sessionId: string,
): Effect.Effect<readonly RecordingWindow[], unknown, Api> =>
  Effect.gen(function* load() {
    const listed = yield* snapshots(projectId, sessionId, {});
    if (typeof listed === "string" || listed instanceof Uint8Array) {
      return yield* new RecordingNotLoaded({});
    }
    const { sources, sources_version: version } = listed;
    const budget = new Budget();
    const events: WindowEvent[] = [];
    const readRange = (
      first: number,
      last: number,
    ): Effect.Effect<void, unknown, Api> =>
      blockText(projectId, sessionId, { first, last, version }).pipe(
        Effect.flatMap((text) =>
          Effect.try({
            try: () => {
              budget.spend(text.length);
              for (const event of parseBlock(text, budget)) {
                events.push(event);
              }
            },
            catch: unplayable,
          }),
        ),
        Effect.catchIf(
          (error) => first !== last && isBadRequest(error),
          () => {
            const middle = Math.floor((first + last) / 2);
            return Effect.andThen(
              readRange(first, middle),
              readRange(middle + 1, last),
            );
          },
        ),
      );
    for (let first = 0; first < sources.length; first += BLOCKS_PER_REQUEST) {
      const last = Math.min(first + BLOCKS_PER_REQUEST, sources.length) - 1;
      yield* readRange(first, last);
    }
    return byWindow(events);
  });

const loadSnapshots = (
  projectId: number,
  sessionId: string,
  listings: number,
): Effect.Effect<readonly RecordingWindow[], unknown, Api> =>
  loadListedSnapshots(projectId, sessionId).pipe(
    Effect.catchIf(
      (error) => listings > 1 && isConflict(error),
      () => loadSnapshots(projectId, sessionId, listings - 1),
    ),
  );

export const snapshotsAtom = queryFamily(
  ({ projectId, sessionId }: OfRecording) =>
    loadSnapshots(projectId, sessionId, LISTINGS),
  () => ({ fresh: SNAPSHOT_FRESH }),
);
