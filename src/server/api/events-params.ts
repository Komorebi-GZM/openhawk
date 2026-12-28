import { Effect, Schema } from "effect";

import { storedTextProblem } from "../hawkql/literal.ts";
import { isDigits, isUuid } from "../lib/ids.ts";
import { queryDecoder, refusing, Text, textWhere } from "./decoding.ts";
import { invalidInput } from "./errors.ts";
import { momentOf } from "./relative-dates.ts";

export const BEFORE_SLACK_MS = 5000;

export const isPersonPk = (text: string): boolean =>
  isDigits(text) && Number.isSafeInteger(Number(text));

const UNSUPPORTED = ["properties", "select", "where", "action_id"] as const;

const TRUE_TEXT = new Set(["true", "1"]);

export const includesPerson = ({ searchParams }: URL) =>
  TRUE_TEXT.has(searchParams.get("include_person")?.toLowerCase() ?? "");

const PRECISE =
  /^(?<year>\d{4})-(?<month>\d\d)-(?<day>\d\d)T(?<hour>\d\d):(?<minute>\d\d):(?<second>\d\d)\.\d{4,6}(?:Z|[+-](?<zoneHour>\d\d):(?<zoneMinute>\d\d))$/u;

const isPrecise = (text: string): boolean => {
  const parts = PRECISE.exec(text)?.groups;
  if (parts === undefined) {
    return false;
  }
  const [year, month, day, hour, minute, second] = [
    "year",
    "month",
    "day",
    "hour",
    "minute",
    "second",
  ].map((name) => Number(parts[name]));
  const date = new Date(Date.UTC(year ?? 0, (month ?? 0) - 1, day ?? 0));
  const zoneHour = Number(parts["zoneHour"] ?? "0");
  const zoneMinute = Number(parts["zoneMinute"] ?? "0");
  return (
    zoneHour < 16 &&
    zoneMinute < 60 &&
    date.getUTCMonth() === (month ?? 0) - 1 &&
    date.getUTCDate() === day &&
    (hour ?? 24) < 24 &&
    (minute ?? 60) < 60 &&
    (second ?? 60) < 60
  );
};

export const timeParam = (
  name: string,
  text: string,
  reading: { readonly now: number; readonly timezone: string },
) =>
  Effect.map(momentOf(name, text, reading), (moment) =>
    isPrecise(text) ? text : moment,
  );

const NEWEST_FIRST = /^\s*(?:\[\s*"-timestamp"\s*\]\s*)?$/u;

const StoredText = textWhere(storedTextProblem);

export const eventFilters = queryDecoder(
  Schema.Struct({
    ...refusing(
      UNSUPPORTED,
      ["", "[]"],
      (name) =>
        `OpenHawk's events list doesn't support ${name}. Use SQL with the query endpoint instead.`,
    ),
    orderBy: textWhere(
      (order) =>
        NEWEST_FIRST.test(order) ||
        'OpenHawk\'s events list has the newest events first, so orderBy can only be ["-timestamp"]. Use SQL with the query endpoint for another order.',
    ),
    format: textWhere(
      (format) => format !== "csv" || "OpenHawk answers JSON only.",
    ),
    event: StoredText,
    distinct_id: StoredText,
    before: Text,
    after: Text,
  }),
);

const PageNumber = textWhere(
  (text) => /^\d{0,15}$/u.test(text) || "A valid integer is required.",
);

export const eventPage = queryDecoder(
  Schema.Struct({
    limit: PageNumber,
    offset: PageNumber,
    person_id: textWhere(
      (text) =>
        text === "" ||
        isUuid(text) ||
        isPersonPk(text) ||
        `'${text}' isn't a person's id or UUID.`,
    ),
  }),
);

export const literalTextProblem = (
  name: string,
  values: readonly (string | null | undefined)[],
) => {
  const problem = values
    .map((value) =>
      typeof value === "string" ? storedTextProblem(value) : undefined,
    )
    .find((found) => found !== undefined);
  return problem === undefined ? undefined : invalidInput(problem, name);
};
