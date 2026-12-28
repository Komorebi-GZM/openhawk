import { Predicate } from "effect";

export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

const severityNamed = (value: unknown): Severity | null => {
  if (typeof value !== "string") {
    return null;
  }
  const lower = value.toLowerCase();
  return SEVERITIES.find((severity) => severity === lower) ?? null;
};

const LEVELS: Readonly<Record<string, Severity>> = {
  fatal: "critical",
  critical: "critical",
  warning: "medium",
  warn: "medium",
  info: "low",
  log: "low",
  debug: "low",
  trace: "low",
};

const handledFlag = (list: unknown): boolean | undefined => {
  const first: unknown = Array.isArray(list) ? list[0] : undefined;
  const mechanism = Predicate.hasProperty(first, "mechanism")
    ? first.mechanism
    : undefined;
  const handled = Predicate.hasProperty(mechanism, "handled")
    ? mechanism.handled
    : undefined;
  return typeof handled === "boolean" ? handled : undefined;
};

const fromLevel = (
  level: unknown,
  handled: boolean | undefined,
): Severity | null => {
  if (typeof level !== "string") {
    return null;
  }
  const lower = level.toLowerCase();
  if (lower === "error") {
    if (handled === undefined) {
      return null;
    }
    return handled ? "medium" : "high";
  }
  return Object.hasOwn(LEVELS, lower) ? (LEVELS[lower] ?? null) : null;
};

export const initialSeverity = (
  properties: Readonly<Record<string, unknown>>,
): Severity | null =>
  severityNamed(properties["$issue_severity"]) ??
  fromLevel(
    properties["$exception_level"],
    handledFlag(properties["$exception_list"]),
  );
