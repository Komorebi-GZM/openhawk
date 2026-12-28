import { Schema } from "effect";

const OPERATORS = [
  "exact",
  "is_not",
  "icontains",
  "not_icontains",
  "regex",
  "not_regex",
  "starts_with",
  "not_starts_with",
  "ends_with",
  "not_ends_with",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "not_between",
  "is_set",
  "is_not_set",
] as const;

const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
export const FilterValue = Schema.Union([
  Scalar,
  Schema.Array(Scalar),
  Schema.Null,
]);

export const NUMBER = String.raw`^[ \t-\r]*[-+]?([0-9]{1,255}\.?[0-9]{0,255}|\.[0-9]{1,255})([eE][-+]?[0-9]{1,4})?[ \t-\r]*$`;
const NUMERIC = new RegExp(NUMBER, "u");

const isRange = (value: typeof FilterValue.Type | undefined) => {
  if (!Array.isArray(value) || value.length !== 2) {
    return false;
  }
  const [low, high] = value.map((bound) =>
    typeof bound !== "boolean" && NUMERIC.test(String(bound))
      ? Number(bound)
      : Number.NaN,
  );
  return low !== undefined && high !== undefined && low <= high;
};

export const RANGE_FITS = Schema.makeFilter(
  ({
    operator,
    value,
  }: {
    readonly operator?: string | null;
    readonly value?: typeof FilterValue.Type;
  }) =>
    (operator !== "between" && operator !== "not_between") || isRange(value),
  { message: "between and not_between need two numbers, the lower one first." },
);

export const PersonPropertyFilter = Schema.Struct({
  key: Schema.String.annotate({ description: "The person property." }),
  value: Schema.optionalKey(FilterValue),
  operator: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(OPERATORS)).annotate({
      description: "How to compare; exact when left out.",
    }),
  ),
  type: Schema.optionalKey(Schema.Literal("person")),
})
  .check(RANGE_FITS)
  .annotate({ identifier: "PersonPropertyFilter" });
export type PersonPropertyFilter = typeof PersonPropertyFilter.Type;
