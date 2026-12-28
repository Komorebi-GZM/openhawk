import { Option, Schema } from "effect";

import {
  Exception,
  hasSource,
  sentFile,
  withProcessedFrames,
} from "../../shared/exception.ts";

const decodeList = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));
const decodeException = Schema.decodeUnknownOption(Exception);

interface StackFrame {
  readonly name: string;
  readonly location: string;
  readonly source: string;
  readonly inApp: boolean;
  readonly resolved: boolean;
}

export interface ThrownException {
  readonly type: string;
  readonly value: string;
  readonly frames: readonly StackFrame[];
}

const UNNAMED = new Set(["", "?"]);

const nameOf = (name: string | null | undefined): string =>
  name === null || name === undefined || UNNAMED.has(name)
    ? "<anonymous>"
    : name;

const NETWORK_URL = /^[a-z][\d+.a-z-]+:\/\//iu;

const pathOf = (file: string): string => {
  if (!NETWORK_URL.test(file) || !URL.canParse(file)) {
    return file.replace(/[?#].*$/su, "");
  }
  const url = new URL(file);
  return url.pathname === "/" ? `${url.host}/` : url.pathname;
};

const position = (file: string, line: unknown, column: unknown): string =>
  [file, line, column]
    .filter((part) => typeof part === "string" || typeof part === "number")
    .join(":");

const UNKNOWN_FILE = "<unknown>";

export const exceptionsOf = (
  properties: Readonly<Record<string, unknown>>,
): readonly ThrownException[] => {
  const list = Option.getOrElse(
    decodeList(properties["$exception_list"]),
    () => [],
  );
  const exceptions = list.flatMap((item) =>
    Option.toArray(Option.map(decodeException(item), withProcessedFrames)),
  );
  return exceptions.map((exception) => ({
    type: exception.type ?? "Error",
    value: exception.value ?? "",
    frames: (exception.stacktrace?.frames ?? [])
      .map((frame) => {
        const resolved = frame.resolved === true;
        const placed = hasSource(frame);
        const file = (placed ? frame.source : sentFile(frame)) ?? UNKNOWN_FILE;
        const line = placed ? frame.line : frame.lineno;
        const column = placed ? frame.column : frame.colno;
        return {
          name: nameOf(frame.resolved_name ?? frame.function),
          location: position(pathOf(file), line, column),
          source: position(file, line, column),
          inApp: frame.in_app !== false,
          resolved,
        };
      })
      .toReversed(),
  }));
};

export const stackText = (exceptions: readonly ThrownException[]): string =>
  exceptions
    .map(({ type, value, frames }) =>
      [
        value === "" ? type : `${type}: ${value}`,
        ...frames.map(({ name, source }) => `    at ${name} (${source})`),
      ].join("\n"),
    )
    .join("\n\n");
