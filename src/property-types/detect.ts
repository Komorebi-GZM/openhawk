import { Predicate } from "effect";

import { storableText } from "../db/pg.ts";
import type { PropertyTypeNote } from "./notes.ts";
import type { PropertyType } from "./property-types.ts";

const SIX_MONTHS_SECONDS = 15_768_000;
const MAX_NAME_BYTES = 200;
const MAX_EVENT_UPDATES = 10_000;

const NO_PROPERTIES = new Set(["$$plugin_metrics", "$groupidentify"]);
const SKIPPED = new Set([
  "$set",
  "$set_once",
  "$unset",
  "$group_0",
  "$group_1",
  "$group_2",
  "$group_3",
  "$group_4",
  "$groups",
]);
const COUNTED_ONCE = ["$feature/", "$feature_enrollment/"];
const DEVICE_SUBSCRIPTION = "$device_push_subscription_";

const TEXT_PREFIXES = [
  "utm_",
  "$initial_utm_",
  "$feature/",
  "$survey_response",
];
const TEXT_NAMES = new Set([
  "$feature_flag_response",
  "$feature_flag_variant_key",
  "$mcp_protocol_version",
]);
const TIME_WORDS = ["time", "date", "_at", "-at", "createdat", "updatedat"];

const TRUTHS = new Set(["true", "false", "TRUE", "FALSE"]);
const DATE_PREFIX =
  /^(?:\d{4}[/-][0-2]\d[/-][0-3]\d|[0-2]\d[/-][0-3]\d[/-]\d{4})(?:[ T][0-2]\d:[0-6]\d:[0-6]\d.*)?$/u;
const RFC_3339 =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})[Tt ](?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:[Zz]|[+\-\u2212](?:[01]\d|2[0-3]):[0-5]\d)$/u;
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];
const RFC_2822 =
  /^(?:(?<weekday>[a-z]{3}),)?\s*(?<day>\d{1,2})\s+(?<month>[a-z]{3})\s+(?<year>\d{2,})\s+(?:[01]\d|2[0-3])\s*:\s*[0-5]\d(?:\s*:(?:[0-5]\d|60))?\s+(?:[a-ik-z]|ut|gmt|[ecmp][ds]t|[+-](?:[01]\d|2[0-3])[0-5]\d)(?:\s*\((?:\\.|[^()\\])*\))*$/iu;

const dayOf = (year: number, month: number, day: number) => {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date.getUTCMonth() === month && date.getUTCDate() === day
    ? date.getUTCDay()
    : undefined;
};

const isRfc3339 = (text: string) => {
  const parts = RFC_3339.exec(text)?.groups;
  return (
    parts !== undefined &&
    dayOf(
      Number(parts["year"]),
      Number(parts["month"]) - 1,
      Number(parts["day"]),
    ) !== undefined
  );
};

const fullYear = (digits: string) => {
  const year = Number(digits);
  if (digits.length > 3) {
    return year;
  }
  return digits.length === 2 && year < 50 ? year + 2000 : year + 1900;
};

const isRfc2822 = (text: string) => {
  const parts = RFC_2822.exec(text)?.groups;
  if (parts === undefined) {
    return false;
  }
  const { weekday, day, month = "", year = "" } = parts;
  const falls = dayOf(
    fullYear(year),
    MONTHS.indexOf(month.toLowerCase()),
    Number(day),
  );
  return (
    falls !== undefined &&
    (weekday === undefined || WEEKDAYS[falls] === weekday.toLowerCase())
  );
};

const isDate = (text: string) =>
  DATE_PREFIX.test(text) || isRfc3339(text) || isRfc2822(text);

const hasTimeWord = (name: string) =>
  TIME_WORDS.some((word) => name.includes(word));

const isRecentTime = (name: string, value: number, now: number) =>
  Number.isInteger(value) &&
  value >= Math.floor(now / 1000) - SIX_MONTHS_SECONDS &&
  value < 2 ** 64 &&
  hasTimeWord(name);

export const detectType = (
  key: string,
  value: unknown,
  now: number,
): PropertyType | undefined => {
  const name = key.toLowerCase();
  if (
    TEXT_NAMES.has(name) ||
    TEXT_PREFIXES.some((prefix) => name.startsWith(prefix))
  ) {
    return "String";
  }
  if (Predicate.isNumber(value)) {
    return isRecentTime(name, value, now) ? "DateTime" : "Numeric";
  }
  if (Predicate.isBoolean(value)) {
    return "Boolean";
  }
  if (!Predicate.isString(value)) {
    return undefined;
  }
  const text = value.trim();
  if (TRUTHS.has(text)) {
    return "Boolean";
  }
  return isDate(text) ? "DateTime" : "String";
};

const encoder = new TextEncoder();
const MAX_BYTES_PER_UNIT = 3;
const fits = (name: string) =>
  name.length * MAX_BYTES_PER_UNIT <= MAX_NAME_BYTES ||
  encoder.encode(name).byteLength <= MAX_NAME_BYTES;

const personUpdates = (value: unknown) =>
  Predicate.isObject(value)
    ? Object.keys(value).filter(
        (name) => fits(name) && !name.startsWith(DEVICE_SUBSCRIPTION),
      ).length
    : 0;

interface SentEvent {
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly receivedMs: number;
}

interface Name {
  readonly text: string;
  readonly place: number;
  readonly updates: number;
  readonly timed: boolean;
  note: PropertyTypeNote | null;
  label: string;
  value: unknown;
}

const nameOf = (key: string, place: number): Name | null =>
  SKIPPED.has(key) || !fits(key)
    ? null
    : {
        text: storableText(key),
        place,
        updates: COUNTED_ONCE.some((prefix) => key.startsWith(prefix)) ? 1 : 2,
        timed: hasTimeWord(key.toLowerCase()),
        note: null,
        label: "",
        value: undefined,
      };

const keepsType = ({ note, timed, value: last }: Name, value: unknown) =>
  Predicate.isNumber(value)
    ? note?.[1] === "Numeric" && !timed
    : note !== null && last === value;

export type TypesOfEvent = (event: SentEvent) => readonly PropertyTypeNote[];

export const typeNotes = (): TypesOfEvent => {
  const names = new Map<string, Name | null>();
  const lists = new Map<string, readonly PropertyTypeNote[]>();
  const known = (key: string) => {
    const held = names.get(key);
    if (held !== undefined) {
      return held;
    }
    const name = nameOf(key, names.size);
    names.set(key, name);
    return name;
  };
  const noteOf = (name: Name, key: string, value: unknown, now: number) => {
    if (keepsType(name, value)) {
      return name.note;
    }
    const type = detectType(key, value, now);
    if (type === undefined) {
      return null;
    }
    name.value = value;
    if (name.note?.[1] !== type) {
      name.note = [name.text, type];
      name.label = `${name.place}${type},`;
    }
    return name.note;
  };
  return ({ event, properties, receivedMs }) => {
    if (NO_PROPERTIES.has(event) || !fits(event)) {
      return [];
    }
    const found: PropertyTypeNote[] = [];
    let labels = "";
    let updates =
      1 +
      personUpdates(properties["$set"]) +
      personUpdates(properties["$set_once"]);
    for (const key of Object.keys(properties)) {
      const name = known(key);
      if (name === null) {
        continue;
      }
      updates += name.updates;
      const note = noteOf(name, key, properties[key], receivedMs);
      if (note !== null) {
        found.push(note);
        labels += name.label;
      }
    }
    if (updates > MAX_EVENT_UPDATES) {
      return [];
    }
    const list = lists.get(labels) ?? found;
    lists.set(labels, list);
    return list;
  };
};
