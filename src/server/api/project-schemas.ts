import { Schema, Struct } from "effect";

import { optionalStruct, schemaOf } from "./drf-body.ts";
import type { FieldName, WritableName } from "./project-table.ts";
import { FIELD_NAMES, isWritable, PROJECT_FIELDS } from "./project-table.ts";

const isReadOnly = (
  name: FieldName,
): name is Exclude<FieldName, WritableName> => !isWritable(name);

const schemasOf = <Names extends FieldName>(names: readonly Names[]) =>
  Struct.map(Struct.pick(PROJECT_FIELDS, names), schemaOf);

export const ProjectFields = optionalStruct(
  schemasOf(FIELD_NAMES.filter((name) => isWritable(name))),
);

export const ProjectCreateFields = ProjectFields.mapFields(
  Struct.omit(["logo_media_id", "home_tab_dashboard", "api_token"]),
);

export const ProjectDetail = Schema.Struct({
  ...schemasOf(FIELD_NAMES.filter((name) => isReadOnly(name))),
  ...ProjectFields.fields,
  api_token: PROJECT_FIELDS.api_token.schema,
});

const { schema: Flag } = PROJECT_FIELDS.is_demo;

const TeamBasic = {
  id: PROJECT_FIELDS.id.schema,
  uuid: PROJECT_FIELDS.uuid.schema,
  organization: PROJECT_FIELDS.organization.schema,
  project_id: PROJECT_FIELDS.project_id.schema,
  api_token: PROJECT_FIELDS.api_token.schema,
  name: Schema.String,
  completed_snippet_onboarding: Flag,
  has_completed_onboarding_for:
    PROJECT_FIELDS.has_completed_onboarding_for.schema,
  ingested_event: Flag,
  is_demo: Flag,
  timezone: PROJECT_FIELDS.timezone.schema,
  access_control: Flag,
};

export const ProjectListItem = Schema.Struct({
  ...TeamBasic,
  tags: PROJECT_FIELDS.tags.schema,
});

export const OrganizationTeam = Schema.Struct({
  ...TeamBasic,
  project_group: Schema.NullOr(Schema.String),
});

export const OrganizationProject = Schema.Struct({
  id: Schema.Int,
  organization_id: Schema.NullOr(Schema.String),
  name: Schema.String,
  logo_media_id: PROJECT_FIELDS.logo_media_id.schema,
});
