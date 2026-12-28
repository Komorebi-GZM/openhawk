import { Effect, Predicate } from "effect";

import type { ProjectRecord } from "../../projects/projects.ts";
import type { Caller } from "./auth.ts";
import { listGroupTypes } from "./groups.ts";
import type { Role } from "./members.ts";
import { retentionPeriod } from "./project-checks.ts";
import type {
  OrganizationProject,
  OrganizationTeam,
  ProjectDetail,
  ProjectListItem,
} from "./project-schemas.ts";
import type { NamesOf, WithStored } from "./project-table.ts";
import {
  COMPUTED_VALUES,
  CONFIG_DEFAULTS,
  FIELD_NAMES,
  SETTING_DEFAULTS,
} from "./project-table.ts";
import { iso } from "./row-schemas.ts";

export const membershipLevel = (role: Role | null): number | null => {
  if (role === null) {
    return null;
  }
  return { member: 1, admin: 8, owner: 15 }[role];
};

const projectMembershipLevel = (role: Role | null): number | null => {
  const level = membershipLevel(role);
  return level === null ? null : Math.min(level, 8);
};

const userAccessLevel = (role: Role | null): string | null => {
  if (role === null) {
    return null;
  }
  return role === "member" ? "member" : "admin";
};

const settingsOf = (row: ProjectRecord): Record<string, unknown> => {
  const values: Record<string, unknown> = { ...SETTING_DEFAULTS };
  for (const [name, value] of Object.entries(row.settings)) {
    if (Object.hasOwn(SETTING_DEFAULTS, name)) {
      values[name] = value;
    }
  }
  for (const [name, fallback] of Object.entries(CONFIG_DEFAULTS)) {
    const stored = row.settings[name];
    values[name] =
      Predicate.isObject(stored) && Predicate.isObject(fallback)
        ? { ...fallback, ...stored }
        : fallback;
  }
  return values;
};

const tagsOf = (row: ProjectRecord): unknown => settingsOf(row)["tags"];

export const projectDetail = (
  row: ProjectRecord,
  caller: Caller,
  apiHost: string,
) =>
  Effect.map(listGroupTypes(row.id), (groupTypes) => {
    const own: Required<
      Pick<typeof ProjectDetail.Type, NamesOf<"row" | "column">>
    > = {
      id: row.id,
      organization: caller.orgId,
      name: row.name,
      created_at: iso(row.createdAt),
      effective_membership_level: projectMembershipLevel(caller.role),
      has_group_types: groupTypes.length > 0,
      group_types: groupTypes,
      updated_at: iso(row.updatedAt),
      uuid: row.uuid,
      api_token: row.token,
      anonymize_ips: row.anonymizeIps,
      ingested_event: row.ingestedEvent,
      session_recording_retention_period: retentionPeriod(
        row.replayRetentionDays,
      ),
      is_pending_deletion: row.deletingAt !== null,
      deletion_scheduled_at:
        row.deletingAt === null ? null : iso(row.deletingAt),
      project_id: row.id,
      user_access_level: userAccessLevel(caller.role),
      api_host: apiHost,
    };
    const values: Readonly<Record<string, unknown>> = {
      ...settingsOf(row),
      ...COMPUTED_VALUES,
      ...own,
    };
    return Object.fromEntries(
      FIELD_NAMES.map((field) => [field, values[field]]),
    );
  });

const teamBasic = (row: ProjectRecord, orgId: string | null) => {
  const settings = settingsOf(row);
  return {
    id: row.id,
    uuid: row.uuid,
    organization: orgId,
    project_id: row.id,
    api_token: row.token,
    name: row.name,
    completed_snippet_onboarding: settings["completed_snippet_onboarding"],
    has_completed_onboarding_for: settings["has_completed_onboarding_for"],
    ingested_event: row.ingestedEvent,
    is_demo: settings["is_demo"],
    timezone: settings["timezone"],
    access_control: settings["access_control"],
  };
};

export const projectListItem = (
  row: ProjectRecord,
  orgId: string | null,
): WithStored<typeof ProjectListItem.Type> => ({
  ...teamBasic(row, orgId),
  tags: tagsOf(row),
});

export const GROUP_TAG = "project-group:";

export const organizationTeam = (
  row: ProjectRecord,
  orgId: string | null,
): WithStored<typeof OrganizationTeam.Type> => {
  const tags = tagsOf(row);
  const group = (Array.isArray(tags) ? tags : [])
    .filter(
      (tag): tag is string =>
        typeof tag === "string" && tag.startsWith(GROUP_TAG),
    )
    .toSorted()
    .at(0);
  return {
    ...teamBasic(row, orgId),
    project_group: group === undefined ? null : group.slice(GROUP_TAG.length),
  };
};

export const organizationProject = (
  row: ProjectRecord,
  orgId: string | null,
): WithStored<typeof OrganizationProject.Type> => ({
  id: row.id,
  organization_id: orgId,
  name: row.name,
  logo_media_id: settingsOf(row)["logo_media_id"],
});
