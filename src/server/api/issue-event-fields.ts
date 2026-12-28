import { Predicate } from "effect";

import { isInApp } from "../errors/sent-frame.ts";
import { isJsonRecord } from "../lib/json.ts";

type Json = Readonly<Record<string, unknown>>;

const MAX_TEXT_CHARS = 1000;
const MAX_STACK_FRAMES = 50;

export const EVENT_CONTEXTS = [
  "exception",
  "stacktrace",
  "code_variables",
  "environment",
  "release",
  "navigation",
  "correlation",
  "diagnostics",
] as const;
export type EventContext = (typeof EVENT_CONTEXTS)[number];

export const DEFAULT_EVENT_CONTEXTS: readonly EventContext[] = [
  "exception",
  "environment",
  "navigation",
  "correlation",
];

const CONTEXT_PROPERTIES: Readonly<Record<EventContext, readonly string[]>> = {
  exception: [
    "$exception_types",
    "$exception_values",
    "$exception_list",
    "$exception_fingerprint",
    "$exception_level",
    "$exception_handled",
  ],
  stacktrace: ["$exception_list"],
  code_variables: ["$exception_list"],
  environment: [
    "$lib",
    "$lib_version",
    "$browser",
    "$browser_version",
    "$os",
    "$os_version",
    "$app_namespace",
    "$app_version",
    "$device_type",
  ],
  release: ["$exception_release"],
  navigation: ["$current_url", "$screen_name", "$referrer"],
  correlation: [
    "$session_id",
    "$trace_id",
    "$span_id",
    "$ai_trace_id",
    "$ai_span_id",
  ],
  diagnostics: ["$cymbal_errors"],
};

const isEmpty = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === "" ||
  (typeof value === "object" && Object.keys(value).length === 0);

const compact = (record: Json): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(record).filter(([, value]) => !isEmpty(value)),
  );

export const truncatedText = <Value>(
  value: Value,
  maxChars = MAX_TEXT_CHARS,
): Value | string => {
  if (typeof value !== "string" || value.length <= maxChars) {
    return value;
  }
  const { length } = value.replaceAll(/[\u{10000}-\u{10FFFF}]/gu, "_");
  if (length <= maxChars) {
    return value;
  }
  const suffix = `… [truncated from ${length} chars]`;
  const kept = Array.from(value.slice(0, maxChars * 2), (char) => char);
  return `${kept.slice(0, maxChars - suffix.length).join("")}${suffix}`;
};

const without = (record: Json, names: readonly string[]) =>
  Object.fromEntries(
    Object.entries(record).filter(([name]) => !names.includes(name)),
  );

const firstOf = (record: Json, names: readonly string[]): unknown =>
  names.map((name) => record[name]).find((value) => !isEmpty(value));

const recordsIn = (value: unknown): readonly Json[] => {
  const items: readonly unknown[] = Array.isArray(value) ? value : [];
  return items.filter((item) => isJsonRecord(item));
};

const sourceFields = ({ platform }: Json): readonly string[] =>
  platform === "dart"
    ? ["source", "abs_path", "filename"]
    : ["source", "filename", "abs_path"];

const RAW_FIELDS = ["junk_drawer", "raw_id"];

interface FrameChoice {
  readonly onlyAppFrames: boolean;
  readonly codeVariables: boolean;
}

const frameOf = (frame: Json, { codeVariables }: FrameChoice) =>
  compact({
    ...without(
      frame,
      codeVariables ? RAW_FIELDS : [...RAW_FIELDS, "code_variables"],
    ),
    mangled_name: firstOf(frame, ["mangled_name", "function", "name"]),
    source: firstOf(frame, sourceFields(frame)),
    line: firstOf(frame, ["line", "lineno"]),
    column: firstOf(frame, ["column", "colno"]),
  });

const stacktraceOf = (trace: unknown, choice: FrameChoice) => {
  if (!isJsonRecord(trace)) {
    return null;
  }
  const kept = recordsIn(trace["frames"])
    .filter((frame) => !choice.onlyAppFrames || isInApp(frame))
    .map((frame) => frameOf(frame, choice));
  const omitted = Math.max(kept.length - MAX_STACK_FRAMES, 0);
  return compact({
    ...without(trace, RAW_FIELDS),
    frames: kept.slice(omitted),
    frames_omitted: omitted === 0 ? null : omitted,
  });
};

const exceptionOf = (exception: Json, choice: FrameChoice | undefined) =>
  compact({
    type: firstOf(exception, ["type", "exception_type"]),
    value: truncatedText(
      firstOf(exception, ["value", "message", "exception_message"]),
    ),
    module: exception["module"],
    mechanism: exception["mechanism"],
    ...(choice === undefined
      ? {}
      : { stacktrace: stacktraceOf(exception["stacktrace"], choice) }),
  });

const shownProperty = (
  name: string,
  value: unknown,
  choice: FrameChoice | undefined,
): unknown => {
  if (name === "$exception_list" && Array.isArray(value)) {
    return recordsIn(value).map((exception) => exceptionOf(exception, choice));
  }
  if (name === "$exception_values" && Array.isArray(value)) {
    return value.map((text: unknown) => truncatedText(text));
  }
  return value;
};

const withoutRepeatedStacks = () => {
  const seen = new Map<string, Json>();
  return (uuid: string, exceptions: unknown): unknown =>
    Array.isArray(exceptions)
      ? exceptions.map((exception: unknown, index) => {
          if (!isJsonRecord(exception)) {
            return exception;
          }
          const { stacktrace } = exception;
          if (!isJsonRecord(stacktrace) || isEmpty(stacktrace["frames"])) {
            return exception;
          }
          const key = JSON.stringify(stacktrace);
          const first = seen.get(key);
          if (first !== undefined) {
            return { ...exception, stacktrace: first };
          }
          seen.set(key, { same_as_event: uuid, same_as_exception: index });
          return exception;
        })
      : exceptions;
};

interface SampledEvent {
  readonly uuid: string;
  readonly timestamp: string;
  readonly distinct_id: string;
  readonly properties: Json;
}

interface Shown {
  readonly include: readonly EventContext[];
  readonly onlyAppFrames: boolean;
}

export const issueEventFields = (
  events: readonly SampledEvent[],
  { include, onlyAppFrames }: Shown,
) => {
  const names = [
    ...new Set(include.flatMap((context) => CONTEXT_PROPERTIES[context])),
  ];
  const codeVariables = include.includes("code_variables");
  const choice =
    codeVariables || include.includes("stacktrace")
      ? { onlyAppFrames, codeVariables }
      : undefined;
  const deduplicated = withoutRepeatedStacks();
  return events.map((event) => ({
    ...event,
    properties: Object.fromEntries(
      names.flatMap((name) => {
        const value = event.properties[name];
        if (Predicate.isNullish(value)) {
          return [];
        }
        const shown = shownProperty(name, value, choice);
        return [
          [
            name,
            name === "$exception_list"
              ? deduplicated(event.uuid, shown)
              : shown,
          ],
        ];
      }),
    ),
  }));
};

export const topInAppFrame = (
  properties: Json,
  fallback: { readonly function: unknown; readonly source: unknown },
) => {
  const frame = recordsIn(properties["$exception_list"])
    .flatMap(({ stacktrace }) =>
      isJsonRecord(stacktrace) ? recordsIn(stacktrace["frames"]) : [],
    )
    .findLast((each) => isInApp(each));
  if (frame === undefined) {
    return {};
  }
  const name = firstOf(frame, ["function", "mangled_name", "name"]);
  return compact({
    function:
      typeof name === "string" && name !== "?" ? name : fallback.function,
    source:
      firstOf(frame, [...sourceFields(frame), "module"]) ?? fallback.source,
    line: firstOf(frame, ["line", "lineno"]),
    column: firstOf(frame, ["column", "colno"]),
    in_app: true,
  });
};
