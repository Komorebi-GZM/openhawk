import { Schema } from "effect";

import { CountedPage, DateTimeText, Uri, Uuid } from "./api-schemas.ts";
import {
  OrganizationProject,
  OrganizationTeam,
  ProjectListItem,
} from "./project-schemas.ts";
import { IntChoice, MembershipLevel } from "./project-table.ts";

const NullableString = Schema.NullOr(Schema.String);

export const PersonalApiKeyFields = Schema.Struct({
  label: Schema.String,
  description: Schema.optional(NullableString),
  scopes: Schema.Array(Schema.String),
  scoped_teams: Schema.Array(Schema.Int),
  scoped_organizations: Schema.Array(Schema.String),
});

export const PersonalApiKeyPatch = Schema.Struct({
  label: Schema.optional(Schema.String),
  description: Schema.optional(NullableString),
  scopes: Schema.optional(Schema.Array(Schema.String)),
  scoped_teams: Schema.optional(Schema.Array(Schema.Int)),
  scoped_organizations: Schema.optional(Schema.Array(Schema.String)),
});

export const PersonalApiKey = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: NullableString,
  value: NullableString,
  mask_value: NullableString,
  created_at: Schema.String,
  last_used_at: NullableString,
  scopes: Schema.Array(Schema.String),
  scoped_teams: Schema.Array(Schema.Int),
  scoped_organizations: Schema.Array(Schema.String),
  last_rolled_at: NullableString,
  expires_at: Schema.Null,
  user_distinct_id: NullableString,
  current_organization_id: NullableString,
  current_team_id: Schema.NullOr(Schema.Int),
});

const ProjectBasic = Schema.Struct({
  id: Schema.Int,
  organization: NullableString,
  project_id: Schema.Int,
  api_token: Schema.String,
  name: Schema.String,
});

export const ProjectPage = CountedPage(ProjectListItem);

const OrganizationBasic = Schema.Struct({
  id: NullableString,
  name: NullableString,
  membership_level: Schema.NullOr(Schema.Int),
});

const UserOrganization = Schema.Struct({
  ...OrganizationBasic.fields,
  teams: Schema.Array(ProjectBasic),
  projects: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      organization_id: NullableString,
      name: Schema.String,
    }),
  ),
});

const NullBool = Schema.NullOr(Schema.Boolean);

export const OrganizationDetail = Schema.Struct({
  id: NullableString,
  name: Schema.String,
  slug: Schema.String.check(Schema.isPattern(/^[-a-zA-Z0-9_]+$/u)),
  logo_media_id: Schema.NullOr(Uuid),
  created_at: DateTimeText,
  updated_at: DateTimeText,
  membership_level: Schema.NullOr(MembershipLevel),
  membership_joined_at: Schema.NullOr(DateTimeText),
  plugins_access_level: IntChoice([0, 3, 6, 9]),
  teams: Schema.Array(OrganizationTeam),
  projects: Schema.Array(OrganizationProject),
  available_product_features: Schema.NullOr(Schema.Array(Schema.Unknown)),
  is_member_join_email_enabled: Schema.Boolean,
  metadata: Schema.Record(Schema.String, Schema.String),
  customer_id: NullableString,
  enforce_2fa: Schema.optionalKey(NullBool),
  enforce_verified_domains: Schema.optionalKey(NullBool),
  members_can_invite: Schema.optionalKey(NullBool),
  members_can_create_projects: Schema.optionalKey(NullBool),
  members_can_use_personal_api_keys: Schema.optionalKey(Schema.Boolean),
  members_can_see_org_members: Schema.optionalKey(Schema.Boolean),
  allow_publicly_shared_resources: Schema.optionalKey(Schema.Boolean),
  read_only_mcp_access: Schema.optionalKey(NullBool),
  member_notice: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ message: Schema.String, action: Schema.Unknown }),
    ),
  ),
  member_count: Schema.Int,
  is_ai_data_processing_approved: Schema.optionalKey(NullBool),
  is_ai_data_processing_locked: NullBool,
  is_ai_training_opted_in: Schema.optionalKey(NullBool),
  is_ai_training_locked: NullBool,
  is_ai_training_cta_shown: NullBool,
  has_signed_baa: Schema.Boolean,
  default_anonymize_ips: Schema.optionalKey(Schema.Boolean),
  default_role_id: Schema.optionalKey(Schema.NullOr(Uuid)),
  is_active: NullBool,
  is_not_active_reason: NullableString,
  is_pending_deletion: NullBool,
  uses_most_specific_access_resolution: NullBool,
  ip_restrictions: Schema.optionalKey(Schema.Array(Schema.String)),
  ip_restrictions_enabled: Schema.optionalKey(Schema.Boolean),
  ip_restrictions_warning: NullableString,
  external_project_links: Schema.Array(
    Schema.Struct({ id: Uuid, name: Schema.String, url: Uri }),
  ),
});

export const OrganizationPage = CountedPage(OrganizationDetail);

export const CurrentUser = Schema.Struct({
  uuid: Schema.String,
  distinct_id: Schema.String,
  email: NullableString,
  first_name: Schema.String,
  last_name: Schema.String,
  team: Schema.NullOr(ProjectBasic),
  organization: Schema.NullOr(UserOrganization),
  organizations: Schema.Array(OrganizationBasic),
});
