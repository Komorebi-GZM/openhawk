import { Effect, Option, Schema } from "effect";

import { UnreadablePattern } from "../../db/failure.ts";
import { cleanText } from "../lib/clean-text.ts";
import { invalidInput } from "./errors.ts";
import { PersonPropertyFilter } from "./person-filter-schema.ts";

const NEGATED = {
  is_not: "exact",
  not_icontains: "icontains",
  not_starts_with: "starts_with",
  not_ends_with: "ends_with",
  not_regex: "regex",
  not_between: "between",
} as const;

type Operator = NonNullable<PersonPropertyFilter["operator"]>;

export type ValueOperator = Exclude<
  Operator,
  keyof typeof NEGATED | "is_set" | "is_not_set"
>;

const isNegated = (operator: Operator): operator is keyof typeof NEGATED =>
  Object.hasOwn(NEGATED, operator);

export const comparison = (filter: PersonPropertyFilter) => {
  const operator = filter.operator ?? "exact";
  return isNegated(operator)
    ? { operator: NEGATED[operator], negated: true }
    : { operator, negated: false };
};

export const VISITED_PAGE = "visited_page";
export const DISTINCT_ID = "distinct_id";

export const heldByAny = (filter: PersonPropertyFilter) => {
  const { operator, negated } = comparison(filter);
  return operator === "is_not_set"
    ? { filter: { ...filter, operator: "is_set" as const }, negated: true }
    : { filter: { ...filter, operator }, negated };
};

const decodeFilter = Schema.decodeUnknownOption(PersonPropertyFilter);
const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown),
);

const cleanValue = <Value>(value: Value) =>
  typeof value === "string" ? cleanText(value) : value;

const cleanFilter = ({
  value,
  ...filter
}: PersonPropertyFilter): PersonPropertyFilter => ({
  ...filter,
  key: cleanText(filter.key),
  ...(value === undefined
    ? {}
    : {
        value:
          typeof value === "object" && value !== null
            ? value.map((item) => cleanValue(item))
            : cleanValue(value),
      }),
});

const isEmptyFilter = (item: unknown): boolean =>
  item === null ||
  (typeof item === "object" &&
    !Array.isArray(item) &&
    (Object.keys(item).length === 0 ||
      ("type" in item && item.type === "empty")));

const UNSUPPORTED =
  "Only person property filters are supported: objects with a key, an optional value, an operator of exact, is_not, icontains, not_icontains, regex, not_regex, starts_with, not_starts_with, ends_with, not_ends_with, gt, gte, lt, lte, between or not_between with two numbers, is_set or is_not_set, and type person.";

export const likeText = (text: string): string =>
  text.replaceAll(
    /(?<escaped>\\[\\%_])|(?<single>\\)/gu,
    "$<escaped>$<single>$<single>",
  );

const asText = (value: string | number | boolean): string =>
  typeof value === "string" ? value : String(value);

export const filterValues = (
  value: PersonPropertyFilter["value"],
): readonly string[] => {
  if (value === undefined || value === null) {
    return [];
  }
  return typeof value === "object"
    ? value.map((item) => asText(item))
    : [asText(value)];
};

export const tooLongFilter = (filter: PersonPropertyFilter) =>
  filterValues(filter.value).some((term) => term.length > 1024);

const compiledRegex = Option.liftThrowable(
  (pattern: string) => new RegExp(pattern, "u"),
);

const readable = (pattern: string): boolean =>
  Option.isSome(compiledRegex(pattern));

const readablePatterns = (filter: PersonPropertyFilter): boolean =>
  (filter.operator !== "regex" && filter.operator !== "not_regex") ||
  filterValues(filter.value).every((pattern) => readable(pattern));

export const personFilters = (raw: unknown) =>
  Effect.gen(function* parsePersonFilters() {
    let value = raw;
    if (typeof raw === "string") {
      if (raw === "") {
        return [];
      }
      const parsed = decodeJson(raw);
      if (Option.isNone(parsed)) {
        return yield* invalidInput(
          "properties must be a JSON list of filters.",
          "properties",
        );
      }
      value = parsed.value;
    }
    if (!Array.isArray(value)) {
      return [];
    }
    const filters: PersonPropertyFilter[] = [];
    for (const item of value) {
      if (isEmptyFilter(item)) {
        continue;
      }
      const filter = Option.map(decodeFilter(item), cleanFilter);
      if (Option.isNone(filter)) {
        return yield* invalidInput(UNSUPPORTED, "properties");
      }
      if (tooLongFilter(filter.value)) {
        return yield* invalidInput(
          "Property filter values can contain at most 1024 characters.",
          "properties",
        );
      }
      if (!readablePatterns(filter.value)) {
        return yield* invalidInput(
          `Invalid regex pattern in the filter on ${filter.value.key}.`,
          "properties",
        );
      }
      filters.push(filter.value);
    }
    return filters;
  });

export const readablePattern = <Value, Failure, Needs>(
  effect: Effect.Effect<Value, Failure | UnreadablePattern, Needs>,
) =>
  Effect.mapError(effect, (error) =>
    error instanceof UnreadablePattern
      ? invalidInput(
          "Invalid regex pattern in a property filter.",
          "properties",
        )
      : error,
  );
