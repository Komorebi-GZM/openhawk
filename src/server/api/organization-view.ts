import type { DateTime } from "effect";

import type { ProjectRecord } from "../../projects/projects.ts";
import type { OrganizationDetail } from "./account-schemas.ts";
import type { Caller } from "./auth.ts";
import {
  membershipLevel,
  organizationProject,
  organizationTeam,
} from "./project-view.ts";
import { iso } from "./row-schemas.ts";

const slugOf = (name: string): string =>
  name
    .normalize("NFKD")
    .replaceAll(/[\u{80}-\u{10FFFF}]/gu, "")
    .toLowerCase()
    .replaceAll(/[^\w\s-]/gu, "")
    .replaceAll(/[-\s]+/gu, "-")
    .replaceAll(/^[-_]+|[-_]+$/gu, "");

type WithProjects<Answer> = Omit<Answer, "teams" | "projects"> & {
  readonly teams: readonly ReturnType<typeof organizationTeam>[];
  readonly projects: readonly ReturnType<typeof organizationProject>[];
};

interface OrganizationFacts {
  readonly projects: readonly ProjectRecord[];
  readonly memberCount: number;
  readonly createdAt: DateTime.Utc;
}

export const organizationDetail = (
  caller: Caller,
  facts: OrganizationFacts,
): WithProjects<typeof OrganizationDetail.Type> => {
  const name = caller.orgName ?? caller.orgId ?? "";
  const since = iso(facts.createdAt);
  return {
    id: caller.orgId,
    name,
    slug: slugOf(name),
    logo_media_id: null,
    created_at: since,
    updated_at: since,
    membership_level: membershipLevel(caller.role),
    membership_joined_at: null,
    plugins_access_level: 0,
    teams: facts.projects.map((row) => organizationTeam(row, caller.orgId)),
    projects: facts.projects.map((row) =>
      organizationProject(row, caller.orgId),
    ),
    available_product_features: [],
    is_member_join_email_enabled: true,
    metadata: { instance_tag: "none" },
    customer_id: null,
    enforce_2fa: null,
    enforce_verified_domains: null,
    members_can_invite: true,
    members_can_create_projects: false,
    members_can_use_personal_api_keys: true,
    members_can_see_org_members: true,
    allow_publicly_shared_resources: true,
    read_only_mcp_access: false,
    member_notice: null,
    member_count: facts.memberCount,
    is_ai_data_processing_approved: true,
    is_ai_data_processing_locked: false,
    is_ai_training_opted_in: true,
    is_ai_training_locked: false,
    is_ai_training_cta_shown: true,
    has_signed_baa: false,
    default_anonymize_ips: false,
    default_role_id: null,
    is_active: true,
    is_not_active_reason: null,
    is_pending_deletion: false,
    uses_most_specific_access_resolution: true,
    ip_restrictions: [],
    ip_restrictions_enabled: false,
    ip_restrictions_warning: null,
    external_project_links: [],
  };
};
