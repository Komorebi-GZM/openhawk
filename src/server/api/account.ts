import { DateTime, Effect, Option } from "effect";
import type { HttpServerRequest } from "effect/http";
import { HttpServerResponse } from "effect/http";

import { Projects } from "../../projects/projects.ts";
import type { Caller } from "./auth.ts";
import {
  authenticate,
  firstProject,
  keyProjects,
  reachesOwnOrganization,
  requireScope,
  scopeFor,
} from "./auth.ts";
import { keyLacksOrganization, methodNotAllowed, notFound } from "./errors.ts";
import { Members } from "./members.ts";
import { organizationDetail } from "./organization-view.ts";
import { pageOf, pageQuery, searchOf } from "./pagination.ts";
import { drfLinks } from "./project-list.ts";
import { membershipLevel } from "./project-view.ts";
import {
  allProjectRows,
  projectBasic,
  projectCollection,
  projectItem,
  removeProject,
  changeProject,
  newProject,
  scopedKeysRefused,
} from "./projects.ts";

const json = (body: unknown) => HttpServerResponse.jsonUnsafe(body);

const organizationBasic = (caller: Caller) => ({
  id: caller.orgId,
  name: caller.orgName ?? caller.orgId,
  membership_level: membershipLevel(caller.role),
});

type ProjectBasic = ReturnType<typeof projectBasic>;

const userOrganization = (caller: Caller, teams: readonly ProjectBasic[]) => ({
  ...organizationBasic(caller),
  teams,
  projects: teams.map((project) => ({
    id: project.id,
    organization_id: caller.orgId,
    name: project.name,
  })),
});

const allProjects = (caller: Caller) =>
  Effect.map(allProjectRows, (rows) =>
    rows.map((row) => projectBasic(row, caller.orgId)),
  );

const fullOrganization = (caller: Caller) =>
  Effect.gen(function* describeOrganization() {
    const projects = yield* allProjectRows;
    const memberCount = yield* (yield* Members).count;
    const at = yield* (yield* Projects).firstCreatedAt;
    const createdAt = at ?? (yield* DateTime.now);
    return organizationDetail(caller, { projects, memberCount, createdAt });
  });

const keyReach = (caller: Caller, projects: readonly ProjectBasic[]) => {
  const scoped = keyProjects(caller.key);
  const teams =
    scoped.length === 0
      ? projects
      : projects.filter((project) => scoped.includes(project.id));
  const organizations = caller.key?.scopedOrganizations ?? [];
  const reachable =
    caller.role !== null &&
    (scoped.length === 0 || teams.length > 0) &&
    (organizations.length === 0 ||
      (caller.orgId !== null && organizations.includes(caller.orgId)));
  return { scoped, teams: reachable ? teams : [], reachable };
};

const teamFor = (
  current: Option.Option<ProjectBasic>,
  reach: ReturnType<typeof keyReach>,
): ProjectBasic | null => {
  const kept = Option.filter(
    current,
    (project) =>
      reach.reachable &&
      (reach.scoped.length === 0 || reach.scoped.includes(project.id)),
  );
  if (Option.isSome(kept)) {
    return kept.value;
  }
  return reach.teams.length === 1 ? (reach.teams[0] ?? null) : null;
};

interface Sent {
  readonly request: HttpServerRequest.HttpServerRequest;
}

const callerWith = (
  request: HttpServerRequest.HttpServerRequest,
  object: string,
) =>
  Effect.tap(authenticate(request), (caller) =>
    requireScope(caller, scopeFor(request, object)),
  );

const refuse =
  (object: string) =>
  ({ request }: Sent) =>
    Effect.flatMap(callerWith(request, object), () =>
      Effect.fail(methodNotAllowed(request.method)),
    );

export const refuseUserMethod = refuse("user");
export const refuseOrganizationMethod = refuse("organization");
export const refuseOrganizationProjectsMethod = refuse("project");

export const currentUserAnswer = ({ request }: Sent) =>
  Effect.gen(function* describeUser() {
    const caller = yield* callerWith(request, "user");
    if (caller.userId === null) {
      return yield* notFound();
    }
    const listed =
      caller.key === null
        ? yield* (yield* Members).member(caller.userId)
        : Option.none();
    const name = Option.match(listed, {
      onNone: () => caller.name,
      onSome: (member) => member.name,
    });
    const reach = keyReach(caller, yield* allProjects(caller));
    const current = reach.reachable ? yield* firstProject([]) : Option.none();
    const row = Option.isNone(current)
      ? Option.none()
      : yield* (yield* Projects).get(current.value);
    return {
      uuid: caller.userId,
      distinct_id: caller.userId,
      email: caller.email,
      first_name: name,
      last_name: "",
      team: teamFor(
        Option.map(row, (project) => projectBasic(project, caller.orgId)),
        reach,
      ),
      organization: reach.reachable
        ? userOrganization(caller, reach.teams)
        : null,
      organizations: reach.reachable ? [organizationBasic(caller)] : [],
    };
  });

const organizationList = (url: URL, caller: Caller) =>
  Effect.gen(function* listOrganizations() {
    const all =
      caller.role === null || !reachesOwnOrganization(caller)
        ? []
        : [yield* fullOrganization(caller)];
    const { limit, offset } = pageOf(pageQuery(searchOf(url)), 100, 1000);
    return {
      count: all.length,
      ...drfLinks(url, { limit, offset, count: all.length }),
      results: all.slice(offset, offset + limit),
    };
  });

const organizationReached = (caller: Caller, organization: string) => {
  const scoped = caller.key?.scopedOrganizations ?? [];
  return scoped.length > 0 && !scoped.includes(organization)
    ? Effect.fail(keyLacksOrganization(organization))
    : Effect.void;
};

const memberOf = (caller: Caller, organization: string) =>
  Effect.gen(function* reachOrganization() {
    const named = organization === "@current" || organization === caller.orgId;
    if (!named || caller.role === null || caller.orgId === null) {
      return yield* notFound();
    }
    yield* organizationReached(caller, caller.orgId);
    return caller;
  });

export const listOrganizationsAnswer = ({ request }: Sent) =>
  Effect.gen(function* listOrganizationsRequest() {
    const caller = yield* callerWith(request, "organization");
    yield* scopedKeysRefused(caller);
    return json(yield* organizationList(new URL(request.originalUrl), caller));
  });

export const getOrganizationAnswer = ({
  request,
  params,
}: Sent & { readonly params: { readonly id: string } }) =>
  Effect.gen(function* getOrganizationRequest() {
    const caller = yield* callerWith(request, "organization");
    yield* memberOf(caller, params.id);
    yield* scopedKeysRefused(caller);
    return json(yield* fullOrganization(caller));
  });

interface OrganizationRequest extends Sent {
  readonly params: { readonly organization_id: string };
}

interface OrganizationProjectRequest extends Sent {
  readonly params: { readonly organization_id: string; readonly id: string };
}

const organizationCaller = ({ request, params }: OrganizationRequest) =>
  Effect.flatMap(callerWith(request, "project"), (caller) =>
    memberOf(caller, params.organization_id),
  );

export const refuseOrganizationProjectMethod = (sent: OrganizationRequest) =>
  sent.request.method === "POST"
    ? refuseOrganizationProjectsMethod(sent)
    : Effect.flatMap(organizationCaller(sent), () =>
        Effect.fail(methodNotAllowed(sent.request.method)),
      );

export const listOrganizationProjectsAnswer = (sent: OrganizationRequest) =>
  Effect.gen(function* listOrganizationProjectsRequest() {
    const caller = yield* organizationCaller(sent);
    return json(
      yield* projectCollection(new URL(sent.request.originalUrl), caller),
    );
  });

export const createOrganizationProjectAnswer = (sent: OrganizationRequest) =>
  Effect.flatMap(organizationCaller(sent), (caller) =>
    newProject(sent.request, new URL(sent.request.originalUrl), caller),
  );

export const getOrganizationProjectAnswer = (
  sent: OrganizationProjectRequest,
) =>
  Effect.flatMap(organizationCaller(sent), (caller) =>
    projectItem(new URL(sent.request.originalUrl), caller, sent.params.id),
  );

export const changeOrganizationProjectAnswer = (
  sent: OrganizationProjectRequest,
) =>
  Effect.flatMap(organizationCaller(sent), (caller) =>
    changeProject(
      sent.request,
      new URL(sent.request.originalUrl),
      caller,
      sent.params.id,
    ),
  );

export const deleteOrganizationProjectAnswer = (
  sent: OrganizationProjectRequest,
) =>
  Effect.flatMap(organizationCaller(sent), (caller) =>
    removeProject(caller, sent.params.id),
  );
