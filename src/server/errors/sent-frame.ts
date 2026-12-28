import { Option } from "effect";

import type { Frame } from "../../shared/exception.ts";
import { sentFile } from "../../shared/exception.ts";
import { isLibraryFrame } from "./library-frame.ts";

export interface NamedFrame {
  readonly source: string | undefined;
  readonly name: string | undefined;
}

export const isWebJs = (frame: Pick<Frame, "platform">): boolean =>
  frame.platform === undefined ||
  frame.platform === "web:javascript" ||
  frame.platform === "javascript";

export const isInApp = (
  frame: Pick<Frame, "platform"> & {
    readonly in_app?: unknown;
    readonly filename?: unknown;
    readonly abs_path?: unknown;
    readonly module?: unknown;
  },
): boolean =>
  frame.in_app !== false &&
  !isLibraryFrame(frame) &&
  !(isWebJs(frame) && frame.filename === "<anonymous>");

const hasLocation = (frame: Frame): boolean =>
  typeof frame.lineno === "number" && typeof frame.colno === "number";

const withoutPosition = (url: string): string => {
  let rest = url;
  for (let index = 0; index < 2; index += 1) {
    const colon = rest.lastIndexOf(":");
    if (colon > rest.lastIndexOf("/")) {
      rest = rest.slice(0, colon);
    }
  }
  return rest;
};

const parseUrl = Option.liftThrowable((text: string) => new URL(text));

const urlPath = (filename: string | null | undefined): string | undefined => {
  if (
    typeof filename !== "string" ||
    !(filename.startsWith("http://") || filename.startsWith("https://"))
  ) {
    return undefined;
  }
  return Option.getOrUndefined(
    Option.map(parseUrl(withoutPosition(filename)), (url) => url.pathname),
  );
};

const keepsJsName = (frame: Frame): boolean => {
  if (!hasLocation(frame) || typeof frame.filename !== "string") {
    return true;
  }
  if (urlPath(frame.filename) === undefined) {
    return false;
  }
  return typeof frame.colno === "number" && frame.colno <= 300;
};

export const processedFrame = (frame: Frame): NamedFrame => ({
  source: frame.source ?? undefined,
  name: frame.resolved_name ?? undefined,
});

export const sentFrame = (frame: Frame): NamedFrame =>
  isWebJs(frame)
    ? {
        source: urlPath(frame.filename),
        name: keepsJsName(frame) ? (frame.function ?? "") : undefined,
      }
    : {
        source: sentFile(frame),
        name: frame.function ?? undefined,
      };
