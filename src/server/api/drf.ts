import { Effect, Predicate } from "effect";

import { pythonText, typeName } from "./drf-python.ts";
import { ApiError } from "./errors.ts";
import { storageProblem } from "./stored-text.ts";

export const fieldError = (attr: string, code: string, detail: string) =>
  new ApiError({
    status: 400,
    type: "validation_error",
    code: code === "invalid" ? "invalid_input" : code,
    detail,
    ...(attr === "non_field_errors" ? {} : { attr }),
  });

export const required = (attr: string) =>
  fieldError(attr, "required", "This field is required.");

const mayNotBeNull = (attr: string) =>
  fieldError(attr, "null", "This field may not be null.");

const invalid = (attr: string, detail: string) =>
  Effect.fail(fieldError(attr, "invalid", detail));

export { pythonText, truthy, typeName } from "./drf-python.ts";

export type Check = (
  attr: string,
  value: unknown,
) => Effect.Effect<unknown, ApiError>;

interface Options {
  readonly nullable?: boolean;
  readonly blank?: boolean;
}

interface ChoiceOptions extends Options {
  readonly shown?: "python" | "json";
}

const jsonText = (value: unknown): string =>
  Array.isArray(value) || Predicate.isObject(value)
    ? JSON.stringify(value)
    : pythonText(value);

const orNull = (attr: string, options: Options) =>
  options.nullable === true
    ? Effect.succeed(null)
    : Effect.fail(mayNotBeNull(attr));

const spellings = (word: string): string[] => [
  word,
  `${word.charAt(0).toUpperCase()}${word.slice(1)}`,
  word.toUpperCase(),
];

const TRUE_VALUES = new Set<unknown>([
  ...["t", "y", "yes", "true", "on", "1"].flatMap((word) => spellings(word)),
  1,
  true,
]);
const FALSE_VALUES = new Set<unknown>([
  ...["f", "n", "no", "false", "off", "0"].flatMap((word) => spellings(word)),
  0,
  false,
]);
const NULL_VALUES = new Set<unknown>(["null", "Null", "NULL", "", null]);

const parseBoolean = (value: unknown): boolean | undefined => {
  if (TRUE_VALUES.has(value)) {
    return true;
  }
  return FALSE_VALUES.has(value) ? false : undefined;
};

const notBoolean = (attr: string, value: unknown) =>
  value === null
    ? mayNotBeNull(attr)
    : fieldError(attr, "invalid", "Must be a valid boolean.");

const booleanField = (
  attr: string,
  value: unknown,
): Effect.Effect<boolean, ApiError> => {
  const parsed = parseBoolean(value);
  return parsed === undefined
    ? Effect.fail(notBoolean(attr, value))
    : Effect.succeed(parsed);
};

const nullBooleanField = (
  attr: string,
  value: unknown,
): Effect.Effect<boolean | null, ApiError> => {
  const parsed = parseBoolean(value);
  if (parsed !== undefined) {
    return Effect.succeed(parsed);
  }
  return NULL_VALUES.has(value)
    ? Effect.succeed(null)
    : Effect.fail(notBoolean(attr, value));
};

export const bool: Check = booleanField;
export const nullBool: Check = nullBooleanField;

export const json =
  (nullable: boolean): Check =>
  (attr, value) =>
    value === null && !nullable
      ? Effect.fail(mayNotBeNull(attr))
      : Effect.succeed(value);

export const objectOrNull =
  (message = "Must provide a dictionary or None."): Check =>
  (attr, value) =>
    value === null || Predicate.isObject(value)
      ? Effect.succeed(value)
      : invalid(attr, message);

export const dictionary: Check = (attr, value) => {
  if (value === null) {
    return Effect.fail(mayNotBeNull(attr));
  }
  return Predicate.isObject(value) && !Array.isArray(value)
    ? Effect.succeed(value)
    : invalid(attr, "Must provide a dictionary.");
};

export const choice =
  (choices: readonly (string | number)[], options: ChoiceOptions = {}): Check =>
  (attr, value) => {
    if (value === null) {
      return orNull(attr, options);
    }
    if (value === "" && options.blank === true) {
      return Effect.succeed("");
    }
    const shown =
      options.shown === "python" ? pythonText(value) : jsonText(value);
    const found = choices.find((each) => String(each) === shown);
    return found === undefined
      ? Effect.fail(
          fieldError(
            attr,
            "invalid_choice",
            `"${shown}" is not a valid choice.`,
          ),
        )
      : Effect.succeed(found);
  };

interface Bounds extends Options {
  readonly min?: number;
  readonly max?: number;
}

const bounded = (
  attr: string,
  number: number,
  bounds: Bounds,
): ApiError | null => {
  if (bounds.max !== undefined && number > bounds.max) {
    return fieldError(
      attr,
      "max_value",
      `Ensure this value is less than or equal to ${bounds.max}.`,
    );
  }
  if (bounds.min !== undefined && number < bounds.min) {
    return fieldError(
      attr,
      "min_value",
      `Ensure this value is greater than or equal to ${bounds.min}.`,
    );
  }
  return null;
};

const INTEGER = /^\s*[+-]?\d+\s*$/u;
const UUID = /^[\da-f]{8}-?[\da-f]{4}-?[\da-f]{4}-?[\da-f]{4}-?[\da-f]{12}$/iu;

export const integer =
  (bounds: Bounds = {}): Check =>
  (attr, value) => {
    if (value === null) {
      return orNull(attr, bounds);
    }
    const text = pythonText(value).replace(/\.0*\s*$/u, "");
    if (typeof value === "boolean" || !INTEGER.test(text)) {
      return invalid(attr, "A valid integer is required.");
    }
    const number = Number.parseInt(text, 10);
    const outside = bounded(attr, number, bounds);
    if (outside !== null) {
      return Effect.fail(outside);
    }
    return Number.isSafeInteger(number)
      ? Effect.succeed(number)
      : invalid(attr, "A valid integer is required.");
  };

const DECIMAL =
  /^(?<sign>[+-]?)(?<whole>\d*)(?:\.(?<fraction>\d*))?(?:[eE](?<exponent>[+-]?\d+))?$/u;

interface Digits {
  readonly total: number;
  readonly places: number;
  readonly whole: number;
}

const decimalDigits = (text: string): Digits | null => {
  const parts = DECIMAL.exec(text)?.groups;
  const whole = parts?.["whole"] ?? "";
  const fraction = parts?.["fraction"] ?? "";
  if (parts === undefined || whole + fraction === "") {
    return null;
  }
  const exponent = Number(parts["exponent"] ?? "0") - fraction.length;
  const digits = (whole + fraction).replace(/^0+(?=\d)/u, "").length;
  if (exponent >= 0) {
    return { total: digits + exponent, places: 0, whole: digits + exponent };
  }
  if (digits > -exponent) {
    return { total: digits, places: -exponent, whole: digits + exponent };
  }
  return { total: -exponent, places: -exponent, whole: 0 };
};

export const decimal =
  (maxDigits: number, places: number, bounds: Bounds): Check =>
  (attr, value) => {
    if (value === null) {
      return orNull(attr, bounds);
    }
    const text = pythonText(value).trim();
    const digits = typeof value === "boolean" ? null : decimalDigits(text);
    if (digits === null) {
      return invalid(attr, "A valid number is required.");
    }
    const tooMany = (code: string, detail: string) =>
      Effect.fail(fieldError(attr, code, detail));
    if (digits.total > maxDigits) {
      return tooMany(
        "max_digits",
        `Ensure that there are no more than ${maxDigits} digits in total.`,
      );
    }
    if (digits.places > places) {
      return tooMany(
        "max_decimal_places",
        `Ensure that there are no more than ${places} decimal places.`,
      );
    }
    if (digits.whole > maxDigits - places) {
      return tooMany(
        "max_whole_digits",
        `Ensure that there are no more than ${maxDigits - places} digits before the decimal point.`,
      );
    }
    const number = Number(text);
    const outside = bounded(attr, number, bounds);
    return outside === null
      ? Effect.succeed(number.toFixed(places))
      : Effect.fail(outside);
  };

interface TextOptions extends Options {
  readonly max?: number;
}

export const storedAs = <Value>(attr: string, value: Value) => {
  const problem = storageProblem(value);
  return problem === undefined
    ? Effect.succeed(value)
    : Effect.fail(fieldError(attr, problem.code, problem.detail));
};

const textValue = (
  attr: string,
  value: unknown,
  options: TextOptions,
): Effect.Effect<string | null, ApiError> => {
  if (value === null) {
    return orNull(attr, options);
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return invalid(attr, "Not a valid string.");
  }
  const trimmed = String(value).trim();
  if (trimmed === "" && options.blank !== true) {
    return Effect.fail(
      fieldError(attr, "blank", "This field may not be blank."),
    );
  }
  if (options.max !== undefined && trimmed.length > options.max) {
    return Effect.fail(
      fieldError(
        attr,
        "max_length",
        `Ensure this field has no more than ${options.max} characters.`,
      ),
    );
  }
  return storedAs(attr, trimmed);
};

export const text =
  (options: TextOptions = {}): Check =>
  (attr, value) =>
    textValue(attr, value, options);

export const charField = (attr: string, value: unknown, max: number) =>
  Effect.map(textValue(attr, value, { max }), (trimmed) => trimmed ?? "");

export const optionalText = (attr: string, value: unknown, max: number) =>
  Effect.map(
    textValue(attr, value, { max, blank: true, nullable: true }),
    (trimmed) => (trimmed === "" ? null : trimmed),
  );

export const listField = (
  attr: string,
  value: unknown,
): Effect.Effect<readonly unknown[], ApiError> => {
  if (value === null) {
    return Effect.fail(mayNotBeNull(attr));
  }
  if (!Array.isArray(value)) {
    return Effect.fail(
      fieldError(
        attr,
        "not_a_list",
        `Expected a list of items but got type "${typeName(value)}".`,
      ),
    );
  }
  const items: readonly unknown[] = value;
  return Effect.succeed(items);
};

export const list =
  (child: Check, options: Options = {}): Check =>
  (attr, value) =>
    value === null
      ? orNull(attr, options)
      : Effect.flatMap(listField(attr, value), (items) =>
          Effect.forEach(items, (item, index) =>
            child(`${attr}__${index}`, item),
          ),
        );

export const notADictionary = (attr: string, value: unknown) =>
  fieldError(
    attr,
    "invalid",
    `Invalid data. Expected a dictionary, but got ${typeName(value)}.`,
  );

export const checkFields = (
  checks: Readonly<Record<string, Check>>,
  given: Readonly<Record<string, unknown>>,
  prefix = "",
) =>
  Effect.gen(function* checkEach() {
    const checked: Record<string, unknown> = {};
    for (const [name, check] of Object.entries(checks)) {
      if (Object.hasOwn(given, name)) {
        const attr = `${prefix}${name}`;
        checked[name] = yield* storedAs(attr, yield* check(attr, given[name]));
      }
    }
    return checked;
  });

export const nested =
  (checks: Readonly<Record<string, Check>>): Check =>
  (attr, value) => {
    if (value === null) {
      return Effect.fail(mayNotBeNull(attr));
    }
    return Predicate.isObject(value)
      ? checkFields(checks, value, `${attr}__`)
      : Effect.fail(notADictionary(`${attr}__non_field_errors`, value));
  };

export const missingRelation =
  (detail: string): Check =>
  (attr, value) => {
    if (value === null) {
      return Effect.succeed(null);
    }
    return typeof value === "string" && UUID.test(value)
      ? Effect.fail(fieldError(attr, "does_not_exist", detail))
      : invalid(attr, "Must be a valid UUID.");
  };

export const relation: Check = (attr, value) => {
  if (value === null) {
    return Effect.succeed(null);
  }
  return typeof value === "number" ||
    (typeof value === "string" && INTEGER.test(value))
    ? Effect.succeed(Number(value))
    : Effect.fail(
        fieldError(
          attr,
          "incorrect_type",
          `Incorrect type. Expected pk value, received ${typeName(value)}.`,
        ),
      );
};
