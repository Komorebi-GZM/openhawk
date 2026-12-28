import { Effect, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import {
  changeOrganizationProjectAnswer,
  createOrganizationProjectAnswer,
  currentUserAnswer,
  deleteOrganizationProjectAnswer,
  getOrganizationAnswer,
  getOrganizationProjectAnswer,
  listOrganizationProjectsAnswer,
  listOrganizationsAnswer,
  refuseOrganizationMethod,
  refuseOrganizationProjectMethod,
  refuseOrganizationProjectsMethod,
  refuseUserMethod,
} from "./account.ts";
import { OpenHawkApi } from "./definition.ts";
import { apiFailures } from "./envelope-live.ts";
import {
  changePersonalApiKey,
  createPersonalApiKey,
  deletePersonalApiKey,
  getPersonalApiKey,
  listPersonalApiKeys,
  refuseKeyMethod,
  rollPersonalApiKey,
} from "./personal-api-keys.ts";
import {
  changeProjectAnswer,
  createProjectAnswer,
  deleteProjectAnswer,
  getProjectAnswer,
  listOrCreateProjectsAnswer,
  listProjectsAnswer,
  refuseProjectMethod,
  refuseProjectsMethod,
} from "./projects.ts";

const Key = Schema.Struct({ id: Schema.String });
const Project = Schema.Struct({ project_id: Schema.String });
const Organization = Schema.Struct({ organization_id: Schema.String });
const OrganizationProject = Schema.Struct({
  ...Organization.fields,
  ...Key.fields,
});

interface Sent<Params> {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly params: Params;
}

const served =
  <Request, Success, Failure, Requirements>(
    answer: (request: Request) => Effect.Effect<Success, Failure, Requirements>,
  ) =>
  (request: Request) =>
    apiFailures(answer(request));

const routed = <Params, Success, Failure, Requirements>(
  params: Schema.Codec<Params, Readonly<Record<string, string | undefined>>>,
  answer: (sent: Sent<Params>) => Effect.Effect<Success, Failure, Requirements>,
) =>
  Effect.gen(function* () {
    return yield* answer({
      request: yield* HttpServerRequest.HttpServerRequest,
      params: yield* HttpRouter.schemaPathParams(params),
    });
  }).pipe(apiFailures);

const json = <Failure, Requirements>(
  body: Effect.Effect<unknown, Failure, Requirements>,
) => Effect.map(body, (value) => HttpServerResponse.jsonUnsafe(value));

const Nothing = Schema.Struct({});

const keyRefusal = routed(Nothing, refuseKeyMethod);
const organizationRefusal = routed(Nothing, refuseOrganizationMethod);

export const ACCOUNT_REFUSALS = {
  listPersonalApiKeys: keyRefusal,
  getPersonalApiKey: keyRefusal,
  rollPersonalApiKey: keyRefusal,
  listProjects: routed(Nothing, refuseProjectsMethod),
  getProject: routed(Nothing, refuseProjectMethod),
  getCurrentUser: routed(Nothing, refuseUserMethod),
  listOrganizations: organizationRefusal,
  getOrganization: organizationRefusal,
  listOrganizationProjects: routed(Nothing, refuseOrganizationProjectsMethod),
  getOrganizationProject: routed(Organization, refuseOrganizationProjectMethod),
};

export const ACCOUNT_HEADS = {
  listPersonalApiKeys: json(routed(Nothing, listPersonalApiKeys)),
  getPersonalApiKey: json(routed(Key, getPersonalApiKey)),
  listProjects: routed(Nothing, listProjectsAnswer),
  getProject: routed(Project, getProjectAnswer),
  getCurrentUser: json(routed(Nothing, currentUserAnswer)),
  listOrganizations: routed(Nothing, listOrganizationsAnswer),
  getOrganization: routed(Key, getOrganizationAnswer),
  listOrganizationProjects: routed(
    Organization,
    listOrganizationProjectsAnswer,
  ),
  getOrganizationProject: routed(
    OrganizationProject,
    getOrganizationProjectAnswer,
  ),
};

const writes = { uninterruptible: true } as const;

export const PersonalApiKeysLive = HttpApiBuilder.group(
  OpenHawkApi,
  "personalApiKeys",
  (handlers) =>
    handlers
      .handle("listPersonalApiKeys", served(listPersonalApiKeys), writes)
      .handleRaw("createPersonalApiKey", served(createPersonalApiKey), writes)
      .handle("getPersonalApiKey", served(getPersonalApiKey), writes)
      .handleRaw(
        "updatePersonalApiKey",
        served(changePersonalApiKey(true)),
        writes,
      )
      .handleRaw(
        "replacePersonalApiKey",
        served(changePersonalApiKey(false)),
        writes,
      )
      .handle("deletePersonalApiKey", served(deletePersonalApiKey), writes)
      .handle("rollPersonalApiKey", served(rollPersonalApiKey), writes),
);

export const ProjectAdminLive = HttpApiBuilder.group(
  OpenHawkApi,
  "projectAdmin",
  (handlers) =>
    handlers
      .handle("listProjects", served(listOrCreateProjectsAnswer), writes)
      .handleRaw("createProject", served(createProjectAnswer), writes)
      .handle("getProject", served(getProjectAnswer), writes)
      .handleRaw("updateProject", served(changeProjectAnswer), writes)
      .handleRaw("replaceProject", served(changeProjectAnswer), writes)
      .handle("deleteProject", served(deleteProjectAnswer), writes),
);

export const AccountLive = HttpApiBuilder.group(
  OpenHawkApi,
  "account",
  (handlers) =>
    handlers
      .handle("getCurrentUser", served(currentUserAnswer), writes)
      .handle("listOrganizations", served(listOrganizationsAnswer), writes)
      .handle("getOrganization", served(getOrganizationAnswer), writes)
      .handle(
        "listOrganizationProjects",
        served(listOrganizationProjectsAnswer),
        writes,
      )
      .handleRaw(
        "createOrganizationProject",
        served(createOrganizationProjectAnswer),
        writes,
      )
      .handle(
        "getOrganizationProject",
        served(getOrganizationProjectAnswer),
        writes,
      )
      .handleRaw(
        "updateOrganizationProject",
        served(changeOrganizationProjectAnswer),
        writes,
      )
      .handleRaw(
        "replaceOrganizationProject",
        served(changeOrganizationProjectAnswer),
        writes,
      )
      .handle(
        "deleteOrganizationProject",
        served(deleteOrganizationProjectAnswer),
        writes,
      ),
);
