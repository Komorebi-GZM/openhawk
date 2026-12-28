import { Effect, Option, Predicate } from "effect";

import type { Check } from "./drf.ts";
import { fieldError, pythonText } from "./drf.ts";

const MAX_DURATION_MS = 30_000;
const PROPERTY_TYPES = ["event", "person"];
const PROPERTY_OPERATORS = [
  "exact",
  "gt",
  "icontains",
  "is_not",
  "lt",
  "not_icontains",
  "not_regex",
  "regex",
];

type Problem = string | undefined;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value);

const firstProblem = (
  items: readonly unknown[],
  problemOf: (item: unknown, index: number) => Problem,
): Problem => {
  let problem: Problem;
  items.some((item, index) => {
    problem = problemOf(item, index);
    return problem !== undefined;
  });
  return problem;
};

const isRate = (value: unknown) =>
  typeof value === "number" && value >= 0 && value <= 1;

const compiles = Option.liftThrowable((pattern: string) => "".search(pattern));

// https://docs.python.org/3/library/re.html#regular-expression-syntax
const UNKNOWN_ESCAPE =
  /^(?:[^\\]|\\[^ceg-mo-qyzCE-MO-RTVXY])*\\[ceg-mo-qyzCE-MO-RTVXY]/u;

const propertiesProblem = (properties: unknown, where: string): Problem => {
  if (!Array.isArray(properties)) {
    return `${where}: 'properties' must be an array.`;
  }
  return firstProblem(properties, (property, index) => {
    if (!isRecord(property)) {
      return `${where}: property ${index} must be a dictionary.`;
    }
    const { key, type, operator } = property;
    if (typeof key !== "string") {
      return `${where}: property ${index} must have a string 'key' field.`;
    }
    if (typeof type !== "string" || !PROPERTY_TYPES.includes(type)) {
      return `${where}: property ${index} must have a 'type' field with value: ${PROPERTY_TYPES.join(", ")}.`;
    }
    if (
      operator !== undefined &&
      (typeof operator !== "string" || !PROPERTY_OPERATORS.includes(operator))
    ) {
      return `${where}: property ${index} has invalid operator '${pythonText(operator)}'. Valid operators: ${PROPERTY_OPERATORS.join(", ")}.`;
    }
    return Object.hasOwn(property, "value")
      ? undefined
      : `${where}: property ${index} must have a 'value' field.`;
  });
};

const eventsProblem = (events: unknown, where: string): Problem => {
  if (!Array.isArray(events)) {
    return `${where}: field 'events' must be an array.`;
  }
  return firstProblem(events, (event, index): Problem => {
    const { name, properties } = isRecord(event) ? event : { name: event };
    if (typeof event !== "string" && !isRecord(event)) {
      return `${where}: event ${index} must be a string or object with 'name'.`;
    }
    if (typeof name !== "string") {
      return `${where}: event ${index} object must have a string 'name' field.`;
    }
    return properties === undefined
      ? undefined
      : propertiesProblem(properties, `${where}, event '${name}'`);
  });
};

const urlsProblem = (urls: unknown, where: string): Problem => {
  if (!Array.isArray(urls)) {
    return `${where}: field 'urls' must be an array.`;
  }
  return firstProblem(urls, (each) => {
    if (!isRecord(each)) {
      return `${where}: URL config must be a dictionary.`;
    }
    const { url, matching } = each;
    if (url === undefined || matching === undefined) {
      return `${where}: URL config must have 'url' and 'matching' fields.`;
    }
    if (matching !== "regex") {
      return `${where}: URL matching must be 'regex'. Got: '${pythonText(matching)}'.`;
    }
    return typeof url === "string" &&
      !UNKNOWN_ESCAPE.test(url) &&
      Option.isSome(compiles(url))
      ? undefined
      : `${where}: invalid regex pattern in URL: '${pythonText(url)}'.`;
  });
};

const INTEGER = /^\s*[+-]?\d+(?:_\d+)*\s*$/u;

const flagIdOf = (id: unknown): number | undefined => {
  if (typeof id === "string" && INTEGER.test(id)) {
    return Number(id.replaceAll("_", ""));
  }
  return typeof id === "number" && Number.isInteger(id) ? id : undefined;
};

const flagProblem = (flag: unknown, where: string): Problem => {
  if (flag === null || typeof flag === "string") {
    return undefined;
  }
  if (!isRecord(flag)) {
    return `${where}: 'flag' must be a string (flag key), object (LinkedFeatureFlag), or null.`;
  }
  if (typeof flag["key"] !== "string") {
    return Object.hasOwn(flag, "key")
      ? `${where}: flag 'key' must be a string.`
      : `${where}: flag object must have 'key' field.`;
  }
  return flag["id"] === undefined || flagIdOf(flag["id"]) !== undefined
    ? undefined
    : `${where}: flag 'id' must be an integer.`;
};

const conditionsProblem = (conditions: unknown, where: string): Problem => {
  if (!isRecord(conditions)) {
    return `${where}: field 'conditions' must be a dictionary.`;
  }
  const { matchType, events, urls, flag, properties } = conditions;
  if (matchType !== undefined && matchType !== "any" && matchType !== "all") {
    return `${where}: invalid matchType '${pythonText(matchType)}'. Must be 'any' or 'all'.`;
  }
  return (
    (events === undefined ? undefined : eventsProblem(events, where)) ??
    (urls === undefined ? undefined : urlsProblem(urls, where)) ??
    (flag === undefined ? undefined : flagProblem(flag, where)) ??
    (properties === undefined
      ? undefined
      : propertiesProblem(properties, where))
  );
};

const groupProblem = (group: unknown, index: number): Problem => {
  const where = `Group ${index}`;
  if (!isRecord(group)) {
    return `${where}: must be a dictionary.`;
  }
  const missing = ["id", "sampleRate", "conditions"].find(
    (field) => !Object.hasOwn(group, field),
  );
  if (missing !== undefined) {
    return `${where}: missing required field '${missing}'.`;
  }
  if (!isRate(group["sampleRate"])) {
    return `${where}: invalid sampleRate '${pythonText(group["sampleRate"])}'. Must be a number between 0 and 1.`;
  }
  const duration = group["minDurationMs"];
  if (duration !== undefined) {
    if (typeof duration !== "number" || !Number.isInteger(duration)) {
      return `${where}: 'minDurationMs' must be an integer.`;
    }
    if (duration < 0 || duration > MAX_DURATION_MS) {
      return `${where}: 'minDurationMs' must be between 0 and 30000 (30 seconds). Got: ${duration}.`;
    }
  }
  return conditionsProblem(group["conditions"], where);
};

const triggerGroupsProblem = (value: unknown): Problem => {
  if (!isRecord(value)) {
    return "Must provide a dictionary or None.";
  }
  const { version, groups, fallbackSampleRate } = value;
  if (version === undefined) {
    return "Missing required field: 'version'.";
  }
  if (version !== 2) {
    return `Invalid version: ${pythonText(version)}. Only version 2 is supported.`;
  }
  if (groups === undefined) {
    return "Missing required field: 'groups'.";
  }
  if (!Array.isArray(groups)) {
    return "Field 'groups' must be an array.";
  }
  return (
    firstProblem(groups, groupProblem) ??
    (fallbackSampleRate === undefined || isRate(fallbackSampleRate)
      ? undefined
      : `Invalid fallbackSampleRate: ${pythonText(fallbackSampleRate)}. Must be a number between 0 and 1.`)
  );
};

const withFlagId = (group: unknown): unknown => {
  if (!isRecord(group) || !isRecord(group["conditions"])) {
    return group;
  }
  const { flag } = group["conditions"];
  return isRecord(flag) && Object.hasOwn(flag, "id")
    ? {
        ...group,
        conditions: {
          ...group["conditions"],
          flag: { ...flag, id: flagIdOf(flag["id"]) },
        },
      }
    : group;
};

const withFlagIds = (value: unknown): unknown =>
  isRecord(value) && Array.isArray(value["groups"])
    ? { ...value, groups: value["groups"].map((group) => withFlagId(group)) }
    : value;

export const recordingTriggerGroups: Check = (attr, value) => {
  const problem = value === null ? undefined : triggerGroupsProblem(value);
  return problem === undefined
    ? Effect.succeed(withFlagIds(value))
    : Effect.fail(fieldError(attr, "invalid", problem));
};

export const recordingLinkedFlag: Check = (attr, value) =>
  value === null
    ? Effect.succeed(null)
    : Effect.fail(
        fieldError(
          attr,
          "unsupported",
          "OpenHawk has no feature flags, so it can't limit recording to one. Send null, and limit recording with recording_domains, trigger groups, URL or event triggers, or a sample rate.",
        ),
      );
