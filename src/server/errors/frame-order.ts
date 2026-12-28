import { Predicate } from "effect";

import { isInApp } from "./sent-frame.ts";

type Json = Readonly<Record<string, unknown>>;

type Version = readonly [number, number, number];

interface Turn {
  readonly turned: "exceptions" | "frames";
  readonly until: Version | null;
}

const TURNS: ReadonlyMap<unknown, Turn> = new Map<unknown, Turn>([
  ["posthog-android", { turned: "frames", until: [3, 56, 0] }],
  ["posthog-elixir", { turned: "frames", until: [2, 13, 0] }],
  ["posthog-flutter", { turned: "frames", until: [5, 33, 0] }],
  ["posthog-go", { turned: "frames", until: [1, 20, 0] }],
  ["posthog-java", { turned: "frames", until: null }],
  ["posthog-php", { turned: "frames", until: [4, 11, 0] }],
  ["posthog-python", { turned: "exceptions", until: [7, 31, 0] }],
  ["posthog-rs", { turned: "frames", until: [0, 19, 0] }],
  ["posthog-server", { turned: "frames", until: [2, 9, 0] }],
]);

const PRERELEASE =
  /^\s*v?\d+\.\d+\.\d+-(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*(?:\+[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*)?\s*$/iu;

const isPrerelease = (value: unknown): boolean =>
  typeof value === "string" && PRERELEASE.test(value);

const versionOf = (value: unknown): Version | undefined => {
  const parts =
    /^\s*v?(?<major>\d+)(?:\.(?<minor>\d+))?(?:\.(?<patch>\d+))?(?:[-+]|\s*$)/iu.exec(
      typeof value === "string" ? value : "",
    )?.groups;
  return parts === undefined
    ? undefined
    : [
        Number(parts["major"]),
        Number(parts["minor"] ?? 0),
        Number(parts["patch"] ?? 0),
      ];
};

const isBefore = (sent: unknown, until: Version): boolean => {
  const version = versionOf(sent);
  if (version === undefined) {
    return true;
  }
  const differs = version.findIndex((part, index) => part !== until[index]);
  return differs === -1
    ? isPrerelease(sent)
    : (version[differs] ?? 0) < (until[differs] ?? 0);
};

const turnOf = (properties: Json): Turn["turned"] | undefined => {
  const turn = TURNS.get(properties["$lib"]);
  if (turn === undefined) {
    return undefined;
  }
  return turn.until === null || isBefore(properties["$lib_version"], turn.until)
    ? turn.turned
    : undefined;
};

const withFrames = (
  exception: unknown,
  change: (frames: readonly unknown[]) => readonly unknown[],
): unknown => {
  if (
    !Predicate.isObject(exception) ||
    !Predicate.isObject(exception["stacktrace"])
  ) {
    return exception;
  }
  const { frames } = exception["stacktrace"];
  return Array.isArray(frames)
    ? {
        ...exception,
        stacktrace: { ...exception["stacktrace"], frames: change(frames) },
      }
    : exception;
};

export const inOneOrder = (properties: Json): Json => {
  const turned = turnOf(properties);
  const list = properties["$exception_list"];
  if (turned === undefined || !Array.isArray(list)) {
    return properties;
  }
  return {
    ...properties,
    $exception_list:
      turned === "exceptions"
        ? list.toReversed()
        : list.map((exception: unknown) =>
            withFrames(exception, (frames) => frames.toReversed()),
          ),
  };
};

const PYTHON_FIELDS = [
  "abs_path",
  "context_line",
  "module",
  "pre_context",
  "post_context",
];

const withPlatform = (frame: unknown): unknown =>
  Predicate.isObject(frame) &&
  !Object.hasOwn(frame, "platform") &&
  PYTHON_FIELDS.some((field) => Object.hasOwn(frame, field))
    ? { ...frame, platform: "python" }
    : frame;

const withOwnCode = (frame: unknown): unknown =>
  Predicate.isObject(frame) && frame["in_app"] !== false && !isInApp(frame)
    ? { ...frame, in_app: false }
    : frame;

const isProcessed = (exception: unknown): boolean =>
  Predicate.hasProperty(exception, "stacktrace") &&
  Predicate.hasProperty(exception.stacktrace, "type") &&
  exception.stacktrace.type === "resolved";

const withChunkId = (frame: unknown): unknown => {
  if (
    !Predicate.isObject(frame) ||
    frame["chunkId"] === undefined ||
    frame["chunk_id"] !== undefined
  ) {
    return frame;
  }
  const { chunkId, ...sent } = frame;
  return { ...sent, chunk_id: chunkId };
};

export const inOneForm = (properties: Json): Json => {
  const list = properties["$exception_list"];
  return Array.isArray(list)
    ? inOneOrder({
        ...properties,
        $exception_list: list.map((exception: unknown) =>
          isProcessed(exception)
            ? exception
            : withFrames(exception, (frames) =>
                frames.map((frame) =>
                  withOwnCode(withPlatform(withChunkId(frame))),
                ),
              ),
        ),
      })
    : properties;
};
