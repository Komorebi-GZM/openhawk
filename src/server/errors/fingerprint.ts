import { Effect, Option, Schema } from "effect";
import { Digest } from "effect/crypto";

import type { Frame } from "../../shared/exception.ts";
import {
  Exception,
  PROCESSED,
  withProcessedFrames,
} from "../../shared/exception.ts";
import type { NamedFrame } from "./sent-frame.ts";
import { isWebJs, processedFrame, sentFrame } from "./sent-frame.ts";

type FingerprintRecordPart =
  | { readonly type: "manual" }
  | {
      readonly type: "exception";
      readonly id: string | null;
      readonly pieces: readonly string[];
    }
  | {
      readonly type: "frame";
      readonly raw_id: string;
      readonly pieces: readonly string[];
    };

export interface ExceptionGroup {
  readonly fingerprint: string;
  readonly record: readonly FingerprintRecordPart[];
  readonly name: string;
  readonly description: string;
}

export const MAX_GROUPED_EXCEPTIONS = 10;
export const MAX_GROUPED_FRAMES = 100;

const crashEnd = (exception: Exception): Exception => {
  const { stacktrace } = exception;
  return stacktrace?.frames && stacktrace.frames.length > MAX_GROUPED_FRAMES
    ? {
        ...exception,
        stacktrace: {
          ...stacktrace,
          frames: stacktrace.frames.slice(-MAX_GROUPED_FRAMES),
        },
      }
    : exception;
};

export const groupedPart = (
  exceptions: readonly Exception[],
): readonly Exception[] =>
  exceptions
    .slice(0, MAX_GROUPED_EXCEPTIONS)
    .map((exception) => crashEnd(exception));

const decodeList = Schema.decodeUnknownOption(Schema.Array(Exception));

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const FIRST_200_CHARACTERS = /^.{0,200}/su;

const maskedMessage = (message: string): string =>
  message
    .replaceAll(/'[^']*'|"[^"]*"/gu, "'*'")
    .replaceAll(
      /0x[\dA-Fa-f]+|[\dA-Fa-f]{8}-[\dA-Fa-f]{4}-[\dA-Fa-f]{4}-[\dA-Fa-f]{4}-[\dA-Fa-f]{12}|[\dA-Fa-f]{16,}/gu,
      "*",
    )
    .replaceAll(/\p{Nd}+(?:\.\p{Nd}+)?/gu, "#");

export const normalizeMessage = (message: string): string =>
  FIRST_200_CHARACTERS.exec(maskedMessage(message))?.[0] ?? "";

export const normalizeSource = (source: string): string => {
  const file = source.split("?")[0] ?? "";
  const base = file.slice(
    Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1,
  );
  return base.replaceAll(/[\dA-Za-z]{8,}/gu, (token) =>
    /\d/u.test(token) || token === token.toUpperCase() ? "*" : token,
  );
};

const encoder = new TextEncoder();

const concatenated = (pieces: readonly string[]): Uint8Array => {
  const parts = pieces.map((piece) => encoder.encode(piece));
  const bytes = new Uint8Array(
    parts.reduce((length, part) => length + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
};

export const rawFrameId = (frame: Frame) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(
      Digest.sha512,
      concatenated([
        frame.function ?? "",
        ...(typeof frame.lineno === "number" && typeof frame.colno === "number"
          ? [String(frame.lineno), String(frame.colno)]
          : []),
        frame.filename ?? "",
      ]),
    ),
  ).pipe(Effect.map((hex) => `${hex}/0`));

export const isMapped = (frame: Frame): boolean =>
  frame.resolved === true && text(frame.source) !== undefined;

const positionInLargeScript = (frame: Frame): string | undefined =>
  frame.resolved_unnamed === true
    ? `<position:${String(frame.line)}:${String(frame.column)}>`
    : undefined;

const namedFrame = (frame: Frame): NamedFrame => {
  if (frame.platform === PROCESSED) {
    return processedFrame(frame);
  }
  if (isMapped(frame)) {
    return {
      source: text(frame.source),
      name:
        positionInLargeScript(frame) ??
        text(frame.resolved_name) ??
        (frame.resolved_anonymous === true ? "<anonymous>" : undefined),
    };
  }
  const { source, name } = sentFrame(frame);
  if (isWebJs(frame)) {
    const unplaced =
      text(frame.chunk_id) !== undefined && typeof frame.colno === "number";
    return {
      source,
      name:
        unplaced || (source !== undefined && name === undefined)
          ? undefined
          : (frame.function ?? ""),
    };
  }
  return {
    source:
      (frame.platform === "dart" ? text(frame.abs_path) : undefined) ??
      text(frame.filename),
    name: frame.function ?? "",
  };
};

const hashedFrame = (frame: Frame) => {
  const { source, name } = namedFrame(frame);
  return {
    file: normalizeSource(source ?? ""),
    module: frame.module?.split("?")[0] ?? "",
    name,
  };
};

const frameValues = (frame: Frame): readonly string[] => {
  const { file, module, name } = hashedFrame(frame);
  return [
    file,
    module,
    ...(name === undefined
      ? [
          frame.function ?? "",
          frame.platform === PROCESSED ? (frame.lang ?? "") : "javascript",
        ]
      : [name]),
  ];
};

const exceptionValues = (exception: Exception): readonly string[] => {
  const frames = exception.stacktrace?.frames;
  return [
    exception.type ?? "Error",
    ...(frames
      ? frames
          .filter(
            (frame, index) =>
              index >= frames.length - MAX_GROUPED_FRAMES ||
              isMapped(frame) ||
              text(frame.chunk_id) === undefined,
          )
          .flatMap((frame) => frameValues(frame))
      : [normalizeMessage(exception.value ?? "")]),
  ];
};

const framePart = Effect.fnUntraced(function* framePart(
  frame: Frame,
): Effect.fn.Return<FingerprintRecordPart, never, Digest.Digest> {
  const { file, module, name } = hashedFrame(frame);
  return {
    type: "frame",
    raw_id: yield* rawFrameId(frame),
    pieces: [
      ...(file === "" ? [] : ["Source file name"]),
      ...(module === "" ? [] : ["Module name"]),
      ...(name === undefined
        ? ["Mangled function name", "Language"]
        : ["Resolved function name"]),
    ],
  };
});

const exceptionParts = Effect.fnUntraced(function* exceptionParts(
  exception: Exception,
): Effect.fn.Return<readonly FingerprintRecordPart[], never, Digest.Digest> {
  const frames = exception.stacktrace?.frames;
  const id =
    typeof exception.id === "string" || typeof exception.id === "number"
      ? String(exception.id)
      : null;
  return [
    {
      type: "exception",
      id,
      pieces: ["Exception Type", ...(frames ? [] : ["Exception Message"])],
    },
    ...(yield* Effect.forEach(frames ?? [], (frame) => framePart(frame))),
  ];
});

const hash = (pieces: readonly string[]) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, encoder.encode(pieces.join("\u0000"))),
  );

const MAX_OWN_FINGERPRINT_BYTES = 64;

const ownFingerprint = (sent: string) => {
  const bytes = encoder.encode(sent);
  return bytes.length > MAX_OWN_FINGERPRINT_BYTES
    ? Digest.Digest.use((digest) => digest.digestHex(Digest.sha512, bytes))
    : Effect.succeed(sent);
};

export const exceptionsOf = (
  properties: Readonly<Record<string, unknown>>,
): readonly Exception[] => {
  const list = decodeList(properties["$exception_list"]);
  if (Option.isSome(list) && list.value.length > 0) {
    return list.value.map((exception) => withProcessedFrames(exception));
  }
  return [
    {
      type: text(properties["$exception_type"]),
      value: text(properties["$exception_message"]),
    },
  ];
};

export const describeExceptions = (
  exceptions: readonly Exception[],
): Pick<ExceptionGroup, "name" | "description"> => {
  const first = exceptions.at(0);
  return { name: first?.type ?? "Error", description: first?.value ?? "" };
};

export const groupExceptions = Effect.fnUntraced(function* groupExceptions(
  exceptions: readonly Exception[],
  properties: Readonly<Record<string, unknown>>,
  withRecord?: boolean,
): Effect.fn.Return<ExceptionGroup, never, Digest.Digest> {
  const custom = properties["$exception_fingerprint"];
  if (typeof custom === "string") {
    return {
      fingerprint: yield* ownFingerprint(custom),
      record: [{ type: "manual" }],
      ...describeExceptions(exceptions),
    };
  }
  return {
    fingerprint: yield* hash(
      exceptions.flatMap((exception) => exceptionValues(exception)),
    ),
    record:
      withRecord === false
        ? []
        : (yield* Effect.forEach(groupedPart(exceptions), (exception) =>
            exceptionParts(exception),
          )).flat(),
    ...describeExceptions(exceptions),
  };
});
