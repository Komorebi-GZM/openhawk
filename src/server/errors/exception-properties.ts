import { Clock, Effect, Predicate } from "effect";
import type { Digest } from "effect/crypto";

import type { Exception, Frame } from "../../shared/exception.ts";
import { hasSource, PROCESSED } from "../../shared/exception.ts";
import type { ExceptionGroup } from "./fingerprint.ts";
import {
  describeExceptions,
  exceptionsOf,
  groupedPart,
  groupExceptions,
  isMapped,
  MAX_GROUPED_EXCEPTIONS,
} from "./fingerprint.ts";
import { inOneForm } from "./frame-order.ts";
import type { GroupingCache } from "./grouping-cache.ts";
import { stackKey } from "./grouping-cache.ts";
import { isRefusedForNow } from "./refused-for-now.ts";
import type { NamedFrame } from "./sent-frame.ts";
import { isInApp, processedFrame, sentFrame } from "./sent-frame.ts";

interface ExceptionProperties {
  readonly $exception_types: readonly string[];
  readonly $exception_values: readonly string[];
  readonly $exception_sources: readonly string[];
  readonly $exception_functions: readonly string[];
  readonly $exception_handled: boolean;
}

const unique = (values: readonly (string | undefined)[]): string[] => [
  ...new Set(values.filter((value) => value !== undefined)),
];

const resolveFrame = (frame: Frame): NamedFrame => {
  if (frame.platform === PROCESSED) {
    return processedFrame(frame);
  }
  return hasSource(frame)
    ? {
        source: frame.source ?? undefined,
        name: frame.resolved_name ?? frame.function ?? undefined,
      }
    : sentFrame(frame);
};

const inAppFrames = (exceptions: readonly Exception[]): NamedFrame[] =>
  exceptions
    .flatMap((exception) => exception.stacktrace?.frames ?? [])
    .filter((frame) => isInApp(frame))
    .map((frame) => resolveFrame(frame));

const isHandled = (exceptions: readonly Exception[]): boolean => {
  const mechanism = exceptions.at(0)?.mechanism;
  return (
    Predicate.hasProperty(mechanism, "handled") && mechanism.handled === true
  );
};

const propertiesOf = (
  exceptions: readonly Exception[],
): ExceptionProperties => {
  const frames = inAppFrames(exceptions);
  return {
    $exception_types: unique(
      exceptions.map((exception) => exception.type ?? "Error"),
    ),
    $exception_values: unique(
      exceptions.map((exception) => exception.value ?? ""),
    ),
    $exception_sources: unique(frames.map((frame) => frame.source)),
    $exception_functions: unique(frames.map((frame) => frame.name)),
    $exception_handled: isHandled(exceptions),
  };
};

export const exceptionProperties = (
  properties: Readonly<Record<string, unknown>>,
): ExceptionProperties => propertiesOf(exceptionsOf(properties));

const MAX_CUT_MESSAGE_BYTES = 10_000;
const MAX_GROUPED_TYPE_BYTES = 255;
const MAX_BYTES_PER_UNIT = 3;
export const CUT_MARK = "...";

const cutText = (text: string, maxBytes: number) => {
  if (text.length * MAX_BYTES_PER_UNIT <= maxBytes) {
    return text;
  }
  const bytes = new TextEncoder().encode(text);
  return bytes.length <= maxBytes
    ? text
    : `${new TextDecoder("utf-8", { ignoreBOM: true }).decode(
        bytes.subarray(0, maxBytes - CUT_MARK.length),
        { stream: true },
      )}${CUT_MARK}`;
};

export const MAX_SENT_TITLE_BYTES = 255;

const sentTitle = (value: unknown): string | undefined =>
  typeof value === "string" ? cutText(value, MAX_SENT_TITLE_BYTES) : undefined;

export const issueTitle = (properties: Readonly<Record<string, unknown>>) => {
  const { name, description } = describeExceptions(exceptionsOf(properties));
  return {
    name: sentTitle(properties["$issue_name"]) ?? name,
    description: sentTitle(properties["$issue_description"]) ?? description,
  };
};

const cutMessage = (message: string) => cutText(message, MAX_CUT_MESSAGE_BYTES);

const withCutMessage = (item: unknown): unknown =>
  Predicate.hasProperty(item, "value") && typeof item.value === "string"
    ? { ...item, value: cutMessage(item.value) }
    : item;

export const withCutMessages = (
  properties: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const { $exception_fingerprint_record: _record, ...kept } = properties;
  const { $exception_list: list, $exception_message: message } = kept;
  const cut = {
    ...kept,
    ...(Array.isArray(list) && {
      $exception_list: list.map((item: unknown) => withCutMessage(item)),
    }),
    ...(typeof message === "string" && {
      $exception_message: cutMessage(message),
    }),
  };
  return {
    ...cut,
    $exception_values: exceptionProperties(cut).$exception_values,
  };
};

export const missingPlatform = "missing field `platform`";
export const lacksRawPlatform = (
  properties: Readonly<Record<string, unknown>>,
): boolean => {
  const list = properties["$exception_list"];
  return (
    Array.isArray(list) &&
    list.some((item: unknown) => {
      if (!Predicate.isObject(item)) {
        return false;
      }
      const trace = item["stacktrace"];
      if (!Predicate.isObject(trace) || trace["type"] !== "raw") {
        return false;
      }
      const frames = trace["frames"];
      return (
        Array.isArray(frames) &&
        frames.some(
          (frame: unknown) =>
            Predicate.isObject(frame) && !Object.hasOwn(frame, "platform"),
        )
      );
    })
  );
};

const hasChunk = (frame: Frame): boolean =>
  typeof frame.chunk_id === "string" && frame.chunk_id !== "";

const withCutTexts = (exceptions: readonly Exception[]): readonly Exception[] =>
  exceptions.map((exception) => ({
    ...exception,
    type:
      typeof exception.type === "string"
        ? cutText(exception.type, MAX_GROUPED_TYPE_BYTES)
        : undefined,
    value:
      typeof exception.value === "string"
        ? cutMessage(exception.value)
        : undefined,
  }));

const withMaskedTypes = (
  exceptions: readonly Exception[],
  properties: Readonly<Record<string, unknown>>,
): readonly Exception[] =>
  properties["$lib"] === "posthog-elixir"
    ? exceptions.map((exception) => ({
        ...exception,
        type: exception.type
          ?.replaceAll(/#PID<\d+\.\d+\.\d+>/gu, "#PID<*>")
          .replaceAll(
            /dropped from queue after \d+ms/gu,
            "dropped from queue after *ms",
          ),
      }))
    : exceptions;

export const analyzeException = (
  properties: Readonly<Record<string, unknown>>,
  submittedProperties = properties,
  capture?: { cache: GroupingCache; projectId: number; timedOut: boolean },
  withRecord?: boolean,
): Effect.Effect<
  {
    readonly group: ExceptionGroup | null;
    readonly properties: Readonly<Record<string, unknown>>;
  },
  never,
  Digest.Digest
> => {
  const {
    $exception_issue_id: _issue,
    $exception_fingerprint_record: _record,
    ...submitted
  } = properties;
  const sent = inOneForm(submitted);
  if (lacksRawPlatform(sent)) {
    return Effect.succeed({
      group: null,
      properties: { ...submitted, $cymbal_errors: [missingPlatform] },
    });
  }
  const exceptions = exceptionsOf(sent);
  const grouped = withCutTexts(exceptions).slice(0, MAX_GROUPED_EXCEPTIONS);
  const original =
    submittedProperties === properties
      ? grouped
      : withCutTexts(exceptionsOf(inOneForm(submittedProperties))).slice(
          0,
          MAX_GROUPED_EXCEPTIONS,
        );
  const chunked = groupedPart(grouped)
    .flatMap((exception) => exception.stacktrace?.frames ?? [])
    .filter((frame) => hasChunk(frame));
  const timedOut = capture?.timedOut === true;
  const isPartial =
    timedOut && chunked.some((frame) => isRefusedForNow(frame.resolve_failure));
  const mapped = !isPartial && chunked.some((frame) => isMapped(frame));
  return groupExceptions(
    withMaskedTypes(isPartial ? original : grouped, submittedProperties),
    submittedProperties,
    withRecord,
  ).pipe(
    Effect.map((group) => ({ ...group, ...describeExceptions(exceptions) })),
    Effect.flatMap((group) => {
      if (
        !capture ||
        chunked.length === 0 ||
        (!mapped && !timedOut) ||
        group.record[0]?.type === "manual"
      ) {
        return Effect.succeed(group);
      }
      return Effect.gen(function* chooseFingerprint() {
        const key = yield* stackKey(original);
        const fingerprint = capture.cache.choose(
          capture.projectId,
          key,
          group.fingerprint,
          mapped,
          yield* Clock.currentTimeMillis,
        );
        return { ...group, fingerprint };
      });
    }),
    Effect.map((group) => ({
      group,
      properties: {
        ...sent,
        ...propertiesOf(exceptions),
        ...(group.record.length > 0 && {
          $exception_fingerprint_record: group.record,
        }),
      },
    })),
  );
};
