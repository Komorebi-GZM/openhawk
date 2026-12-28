import { Effect, Option, Predicate } from "effect";

import { Dashboards } from "../../dashboards/dashboards.ts";
import { Projects, settingsAfter } from "../../projects/projects.ts";
import type { ProjectChanges, ProjectRecord } from "../../projects/projects.ts";
import type { Caller } from "./auth.ts";
import { fieldError, storedAs } from "./drf.ts";
import { ApiError, permissionDenied } from "./errors.ts";
import { RETENTION_DAYS } from "./project-checks.ts";
import {
  adminSettingName,
  COMBINED,
  COLUMNS,
  MERGED,
  PROJECT_ONLY,
  UNSTORED,
  WRITE_CHECKS,
} from "./project-table.ts";
import { GROUP_TAG } from "./project-view.ts";
import { unsupportedModifier } from "./query-settings.ts";

export const isAdmin = (caller: Caller) =>
  caller.role === "owner" || caller.role === "admin";

const GROUP_TAG_PATTERN = /^project-group:[a-z\d]+(?:-[a-z\d]+)*$/u;

export const nameInUse = (name: string) =>
  new ApiError({
    status: 409,
    type: "invalid_request",
    code: "conflict",
    detail: `There is already a project called "${name}" in this organization. Choose a different name.`,
  });

export const tokenInUse = fieldError(
  "api_token",
  "unique",
  "Another project already uses this token.",
);

const groupsOf = (tags: unknown): readonly string[] =>
  (Array.isArray(tags) ? tags : []).filter(
    (tag): tag is string =>
      typeof tag === "string" && tag.startsWith(GROUP_TAG),
  );

const checkGroups = (
  caller: Caller,
  tags: unknown,
  current: ProjectRecord | null,
) => {
  const groups = groupsOf(tags);
  if (groups.length > 1) {
    return Effect.fail(
      fieldError(
        "tags",
        "invalid",
        "A project can belong to only one project group.",
      ),
    );
  }
  if (groups.some((group) => !GROUP_TAG_PATTERN.test(group))) {
    return Effect.fail(
      fieldError(
        "tags",
        "invalid",
        "Project group tags must use project-group:<slug>.",
      ),
    );
  }
  const before = groupsOf(current?.settings["tags"]).join();
  return before !== groups.join() && !isAdmin(caller)
    ? Effect.fail(
        fieldError(
          "tags",
          "invalid",
          "Only organization admins and owners can change project groups.",
        ),
      )
    : Effect.void;
};

const DASHBOARD_LABELS: Readonly<Record<string, string>> = {
  primary_dashboard: "Primary dashboard",
  home_tab_dashboard: "Home tab dashboard",
};

const checkDashboard = (
  name: string,
  id: number,
  current: ProjectRecord | null,
) =>
  Effect.gen(function* ownDashboard() {
    if (current === null) {
      return yield* fieldError(
        name,
        "invalid",
        `${DASHBOARD_LABELS[name]} cannot be set on project creation.`,
      );
    }
    const found = Number.isSafeInteger(id)
      ? yield* (yield* Dashboards).get(current.id, id, false)
      : Option.none();
    return yield* Option.isSome(found)
      ? Effect.void
      : Effect.fail(
          fieldError(
            name,
            "does_not_exist",
            name === "primary_dashboard"
              ? `Invalid pk "${id}" - object does not exist.`
              : "Dashboard does not belong to this team.",
          ),
        );
  });

const checkField = (
  caller: Caller,
  name: string,
  value: unknown,
  current: ProjectRecord | null,
) =>
  Effect.gen(function* oneField() {
    const check = WRITE_CHECKS[name];
    const checked =
      check === undefined
        ? value
        : yield* storedAs(name, yield* check(name, value));
    if (
      name === "name" &&
      typeof checked === "string" &&
      checked !== current?.name &&
      (yield* (yield* Projects).nameTaken(checked, current?.id ?? null))
    ) {
      return yield* nameInUse(checked);
    }
    if (
      name === "api_token" &&
      typeof checked === "string" &&
      (yield* (yield* Projects).tokenTaken(checked, current?.id ?? null))
    ) {
      return yield* tokenInUse;
    }
    if (Object.hasOwn(DASHBOARD_LABELS, name) && typeof checked === "number") {
      yield* checkDashboard(name, checked, current);
    }
    if (name === "proactive_tasks_enabled" && checked === true) {
      return yield* permissionDenied(
        "Proactive tasks can only be enabled for authorized teams.",
      );
    }
    if (
      name === "receive_org_level_activity_logs" &&
      checked !== null &&
      current !== null &&
      !isAdmin(caller)
    ) {
      return yield* permissionDenied(
        "Only organization owners and admins can modify the receive_org_level_activity_logs setting.",
      );
    }
    return checked;
  });

const changesOf = (values: Readonly<Record<string, unknown>>) => {
  const replaced: Record<string, unknown> = {};
  const merged: Record<string, unknown> = {};
  const combined: Record<string, (stored: unknown) => unknown> = {};
  for (const [name, value] of Object.entries(values)) {
    if (COLUMNS.has(name) || UNSTORED.has(name)) {
      continue;
    }
    const combine = COMBINED.get(name);
    if (combine !== undefined) {
      combined[name] = (stored) => combine(stored, value);
    } else if (
      MERGED.has(name) &&
      typeof value === "object" &&
      value !== null
    ) {
      merged[name] = value;
    } else {
      replaced[name] = value;
    }
  }
  return { replaced, merged, combined };
};

export const projectChanges = (
  values: Readonly<Record<string, unknown>>,
): ProjectChanges => {
  const { name, anonymize_ips: anonymizeIps, api_token: token } = values;
  const period = values["session_recording_retention_period"];
  return {
    token: typeof token === "string" ? token : null,
    name: typeof name === "string" ? name : null,
    anonymizeIps: typeof anonymizeIps === "boolean" ? anonymizeIps : null,
    retentionDays:
      typeof period === "string" ? (RETENTION_DAYS[period] ?? null) : null,
    ...changesOf(values),
    touchesTeam: Object.keys(values).some((field) => !PROJECT_ONLY.has(field)),
  };
};

const checkModifiers = (
  values: Readonly<Record<string, unknown>>,
  current: ProjectRecord | null,
) => {
  if (
    !Object.hasOwn(values, "modifiers") &&
    !Object.hasOwn(values, "timezone")
  ) {
    return Effect.void;
  }
  const after: Readonly<Record<string, unknown>> = settingsAfter(
    current?.settings ?? {},
    projectChanges(values),
  );
  const { modifiers, timezone } = after;
  const problem = Predicate.isObject(modifiers)
    ? unsupportedModifier(
        modifiers,
        typeof timezone === "string" ? timezone : "UTC",
      )
    : undefined;
  return problem === undefined ? Effect.void : Effect.fail(problem);
};

export const readProjectBody = (
  caller: Caller,
  body: Readonly<Record<string, unknown>>,
  current: ProjectRecord | null,
) =>
  Effect.gen(function* readBody() {
    const values: Record<string, unknown> = {};
    const keepsToken = current === null || body["api_token"] === current.token;
    for (const name of Object.keys(WRITE_CHECKS).filter(
      (each) =>
        Object.hasOwn(body, each) && !(each === "api_token" && keepsToken),
    )) {
      values[name] = yield* checkField(caller, name, body[name], current);
    }
    const touched = Object.keys(values)
      .flatMap((name) => adminSettingName(name) ?? [])
      .toSorted();
    if (current !== null && touched.length > 0 && !isAdmin(caller)) {
      return yield* permissionDenied(
        `Only project admins can modify these settings: ${touched.join(", ")}`,
      );
    }
    if (Object.hasOwn(values, "tags")) {
      yield* checkGroups(caller, values["tags"], current);
    }
    yield* checkModifiers(values, current);
    return values;
  });
