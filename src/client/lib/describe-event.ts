import type { Icon } from "@phosphor-icons/react";
import {
  BugIcon,
  CursorClickIcon,
  EyeIcon,
  LightningIcon,
  SignOutIcon,
} from "@phosphor-icons/react";
import { Option, Schema } from "effect";

import type { SessionEvent } from "@/client/api/recording-activity";
import { pathOf } from "@/client/components/RecordingTable";

const NAMES: ReadonlyMap<string, string> = new Map([
  ["$pageview", "Pageview"],
  ["$pageleave", "Pageleave"],
  ["$screen", "Screen"],
  ["$autocapture", "Autocapture"],
  ["$copy_autocapture", "Clipboard autocapture"],
  ["$rageclick", "Rageclick"],
  ["$dead_click", "Dead click"],
  ["$exception", "Exception"],
  ["$identify", "Identify"],
  ["$set", "Set person properties"],
  ["$create_alias", "Alias"],
  ["$groupidentify", "Group identify"],
  ["$feature_flag_called", "Feature flag called"],
  ["$opt_in", "Opt in"],
  ["$web_vitals", "Web vitals"],
  ["$$heatmap", "Heatmap"],
  ["$csp_violation", "CSP violation"],
  ["$merge_dangerously", "Merge"],
  ["$element_viewed", "Element viewed"],
  ["$experiment_exposure", "Experiment exposure"],
  ["$feature_enrollment_update", "Feature enrollment"],
  ["$feature_interaction", "Feature interaction"],
  ["$feature_view", "Feature view"],
  ["$ai_generation", "AI generation (LLM)"],
  ["$ai_span", "AI span (LLM)"],
  ["$ai_trace", "AI trace (LLM)"],
  ["$ai_embedding", "AI embedding (LLM)"],
]);

const VERBS: ReadonlyMap<string | null, string> = new Map([
  ["click", "Clicked"],
  ["change", "Changed"],
  ["submit", "Submitted"],
]);
const TAGS: ReadonlyMap<string, string> = new Map([
  ["a", "link"],
  ["img", "image"],
]);
const TAG = /^[a-z][\da-z-]*/u;
const PRESSED = /;(?<element>(?:a|button)[.:].*)/u;
const LABEL = /^[^;]*?attr__aria-label="(?<label>(?:[^"\\]|\\.)*)"/u;

type Described = Pick<SessionEvent, "event" | "action" | "text" | "element">;

const interaction = ({ action, text, element }: Described): string => {
  const target =
    (element.startsWith("svg")
      ? PRESSED.exec(element)?.groups?.["element"]
      : undefined) ?? element;
  const tag = TAG.exec(target)?.[0] ?? "element";
  const done = `${VERBS.get(action) ?? "Interacted with"} ${TAGS.get(tag) ?? tag}`;
  if (text !== null && text !== "") {
    return `${done} with text "${text}"`;
  }
  const label = LABEL.exec(target)?.groups?.["label"];
  return label === undefined
    ? done
    : `${done} with aria label "${label.replaceAll(/\\(?<escaped>.)/gu, "$<escaped>")}"`;
};

export const eventNameOf = (event: string): string => NAMES.get(event) ?? event;

export const titleOf = (event: Described): string =>
  event.event === "$autocapture"
    ? interaction(event)
    : eventNameOf(event.event);

const decodeTexts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const firstOf = (list: string | null): string =>
  Option.getOrElse(decodeTexts(list), () => [])[0] ?? "";

export const detailOf = (
  event: Pick<SessionEvent, "event" | "url" | "error_types" | "error_values">,
): string =>
  event.event === "$exception"
    ? [firstOf(event.error_types), firstOf(event.error_values)]
        .filter((part) => part !== "")
        .join(": ")
    : pathOf(event.url);

const CLICKS = new Set(["$autocapture", "$rageclick", "$dead_click"]);

export type EventKind = "page" | "leave" | "click" | "error" | "other";

export const kindOf = ({ event, action }: SessionEvent): EventKind => {
  if (event === "$pageview") {
    return "page";
  }
  if (event === "$pageleave") {
    return "leave";
  }
  if (event === "$exception") {
    return "error";
  }
  return CLICKS.has(event) && action === "click" ? "click" : "other";
};

export const KIND_ICONS: Record<EventKind, Icon> = {
  page: EyeIcon,
  leave: SignOutIcon,
  click: CursorClickIcon,
  error: BugIcon,
  other: LightningIcon,
};

export const newPagesOf = (
  events: readonly SessionEvent[],
): readonly string[] => {
  let last = "";
  return events.map((event) => {
    const page = pathOf(event.url);
    if (kindOf(event) === "error" || page === "" || page === last) {
      return "";
    }
    last = page;
    return page;
  });
};
