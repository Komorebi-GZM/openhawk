import { Effect, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import type { HttpServerRequest } from "effect/http";
import { HttpServerResponse } from "effect/http";

import { REPLAY_RETENTION_DAYS } from "../../db/tables/replay-retention.ts";
import { Projects, settingsAfter } from "../../projects/projects.ts";
import type { ProjectFilter, ProjectRecord } from "../../projects/projects.ts";
import { forgetToken } from "../ingest/project-tokens.ts";
import { isProjectIdText } from "../lib/ids.ts";
import type { Caller } from "./auth.ts";
import {
  authenticate,
  firstProject,
  keyProjects,
  reachesOwnOrganization,
  requireScope,
  scopeFor,
} from "./auth.ts";
import { author } from "./dashboard-views.ts";
import { defaultStarters } from "./default-dashboard.ts";
import { jsonObject } from "./drf-body.ts";
import {
  ApiError,
  invalidInput,
  keyLacksProject,
  methodNotAllowed,
  notFound,
  permissionDenied,
} from "./errors.ts";
import type { PageQuery } from "./pagination.ts";
import { pageOf, pageQuery, searchOf } from "./pagination.ts";
import { ANY_PROJECT, drfLinks, projectFilter } from "./project-list.ts";
import { CREATE_IGNORES } from "./project-table.ts";
import {
  isAdmin,
  nameInUse,
  projectChanges,
  readProjectBody,
  tokenInUse,
} from "./project-update.ts";
import { projectDetail, projectListItem } from "./project-view.ts";
import { reassignGroup } from "./reassign-group.ts";
import { refuseOutdated } from "./refuse-outdated.ts";
import { wakeWhileEmpty } from "./wake-while-empty.ts";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

export const scopedKeysRefused = (caller: Caller) =>
  keyProjects(caller.key).length > 0
    ? Effect.fail(
        permissionDenied(
          "API keys with scoped projects are only supported on project-based endpoints.",
        ),
      )
    : Effect.void;

export const projectBasic = (row: ProjectRecord, orgId: string | null) => ({
  id: row.id,
  organization: orgId,
  project_id: row.id,
  api_token: row.token,
  name: row.name,
});

const listProjects = (
  caller: Caller,
  query: PageQuery,
  base: URL,
  filter: ProjectFilter = ANY_PROJECT,
) =>
  Effect.gen(function* listProjectsPage() {
    const { limit, offset } = pageOf(query, DEFAULT_LIMIT, MAX_LIMIT);
    const projects = yield* Projects;
    const count = yield* projects.count(filter);
    const rows = yield* projects.page({ ...filter, limit, offset });
    return {
      count,
      ...drfLinks(base, { limit, offset, count }),
      results: rows.map((row) => projectListItem(row, caller.orgId)),
    };
  });

export const allProjectRows = Effect.gen(function* everyPage() {
  const projects = yield* Projects;
  const rows: ProjectRecord[] = [];
  let page: readonly ProjectRecord[];
  do {
    page = yield* projects.page({
      ...ANY_PROJECT,
      limit: MAX_LIMIT,
      offset: rows.length,
    });
    rows.push(...page);
  } while (page.length === MAX_LIMIT);
  return rows;
});

export const everyProject = (caller: Caller) =>
  Effect.map(allProjectRows, (rows) =>
    rows.map((row) => projectListItem(row, caller.orgId)),
  );

export const mintProjectToken = Effect.map(
  SecureRandom.SecureRandom.use((random) => random.randomBytes(32)),
  (bytes) => `phc_${Base64Url.encode(bytes)}`,
);

const newProjectOf = (
  caller: Caller,
  body: Readonly<Record<string, unknown>>,
) =>
  Effect.gen(function* newProjectFromBody() {
    const values = yield* readProjectBody(caller, body, null);
    if (!isAdmin(caller)) {
      return yield* permissionDenied(
        "You need to be an organization admin or above to create new projects.",
      );
    }
    const kept = Object.fromEntries(
      Object.entries(values).filter(([name]) => !CREATE_IGNORES.has(name)),
    );
    const changes = projectChanges(kept);
    return {
      token: yield* mintProjectToken,
      name: changes.name,
      anonymizeIps: changes.anonymizeIps ?? false,
      retentionDays: changes.retentionDays ?? REPLAY_RETENTION_DAYS,
      settings: settingsAfter({}, changes),
      author: author(caller),
      starters: yield* defaultStarters,
    };
  });

const projectPage = (url: URL, caller: Caller) =>
  Effect.flatMap(projectFilter(url), (filter) =>
    listProjects(caller, pageQuery(searchOf(url)), url, filter),
  );

const createFirstProject = (caller: Caller) =>
  Effect.gen(function* createWhenNoneEver() {
    if (caller.key !== null || !isAdmin(caller)) {
      return;
    }
    const projects = yield* Projects;
    if ((yield* projects.count(ANY_PROJECT)) === 0) {
      yield* projects.createFirst(yield* newProjectOf(caller, {}));
    }
  });

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status });

export const createProject = (
  caller: Caller,
  body: Readonly<Record<string, unknown>>,
  apiHost: string,
) =>
  Effect.gen(function* createProjectRow() {
    const project = yield* newProjectOf(caller, body);
    const row = yield* (yield* Projects)
      .create(project)
      .pipe(
        Effect.catchTag("NameTaken", () =>
          Effect.fail(nameInUse(project.name ?? "")),
        ),
      );
    return yield* projectDetail(row, caller, apiHost);
  });

export const updateProjectSettings = (
  caller: Caller,
  row: ProjectRecord,
  body: Readonly<Record<string, unknown>>,
  apiHost: string,
) =>
  Effect.gen(function* updateFromBody() {
    const changes = projectChanges(yield* readProjectBody(caller, body, row));
    const updated = yield* (yield* Projects).update(row.id, changes).pipe(
      Effect.catchTags({
        NameTaken: () => Effect.fail(nameInUse(changes.name ?? "")),
        TokenTaken: () => Effect.fail(tokenInUse),
      }),
    );
    yield* forgetToken(row.token);
    yield* forgetToken(updated.token);
    return yield* projectDetail(updated, caller, apiHost);
  });

const deleteProject = (caller: Caller, row: ProjectRecord) =>
  Effect.gen(function* markDeleting() {
    if (!isAdmin(caller)) {
      return yield* permissionDenied(
        "You don't have sufficient permissions in the project.",
      );
    }
    yield* refuseOutdated;
    const marked = yield* (yield* Projects).markDeleting(row.id);
    if (Option.isNone(marked)) {
      return yield* invalidInput("This project is already being deleted.");
    }
    yield* forgetToken(row.token);
    yield* forgetToken(marked.value.token);
    return marked.value;
  });

export const findProject = (caller: Caller, param: string) =>
  Effect.gen(function* lookUpProject() {
    const limits = keyProjects(caller.key);
    if (param === "@current") {
      const current = yield* firstProject(limits);
      const row = Option.isNone(current)
        ? Option.none<ProjectRecord>()
        : yield* (yield* Projects).get(current.value);
      if (Option.isNone(row) || caller.role === null) {
        return yield* notFound();
      }
      return row.value;
    }
    if (!isProjectIdText(param)) {
      return yield* new ApiError({
        status: 400,
        type: "validation_error",
        code: "invalid_input",
        detail: `Field 'id' expected a number but got '${param}'.`,
      });
    }
    const id = Number(param);
    const row = yield* (yield* Projects).get(id);
    if (Option.isNone(row) || row.value.deletingAt !== null) {
      return yield* notFound();
    }
    if (limits.length > 0 && !limits.includes(id)) {
      return yield* keyLacksProject(id);
    }
    if (caller.role === null) {
      return yield* notFound();
    }
    return row.value;
  });

const collectionReached = (caller: Caller) =>
  Effect.gen(function* reachCollection() {
    yield* scopedKeysRefused(caller);
    if (caller.role === null) {
      return yield* notFound("You need to belong to an organization.");
    }
    return caller;
  });

export const projectCollection = (url: URL, caller: Caller) =>
  Effect.flatMap(collectionReached(caller), () => projectPage(url, caller));

export const newProject = (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
  caller: Caller,
) =>
  Effect.gen(function* newProjectRequest() {
    yield* collectionReached(caller);
    const body = yield* jsonObject(request);
    return json(yield* createProject(caller, body, url.origin), 201);
  });

export const projectItem = (url: URL, caller: Caller, param: string) =>
  Effect.gen(function* showProject() {
    const row = yield* findProject(caller, param);
    yield* wakeWhileEmpty(caller, !row.ingestedEvent);
    return json(yield* projectDetail(row, caller, url.origin));
  });

export const removeProject = (caller: Caller, param: string) =>
  Effect.gen(function* removeProjectRequest() {
    yield* deleteProject(caller, yield* findProject(caller, param));
  });

export const changeProject = (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
  caller: Caller,
  param: string,
) =>
  Effect.gen(function* changeProjectRequest() {
    const row = yield* findProject(caller, param);
    const body = yield* jsonObject(request);
    if (Object.hasOwn(body, "reassign_group_type")) {
      if (request.method !== "PATCH" || Object.keys(body).length !== 1) {
        return yield* invalidInput("Send the reassignment alone in a PATCH.");
      }
      yield* reassignGroup(caller, row.id, body["reassign_group_type"]);
      return json(yield* projectDetail(row, caller, url.origin));
    }
    return json(yield* updateProjectSettings(caller, row, body, url.origin));
  });

interface Sent {
  readonly request: HttpServerRequest.HttpServerRequest;
}

interface ProjectRequest extends Sent {
  readonly params: { readonly project_id: string };
}

const projectScope = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.tap(authenticate(request), (caller) =>
    requireScope(caller, scopeFor(request, "project")),
  );

const adminCaller = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* callerInOrganization() {
    const caller = yield* projectScope(request);
    return reachesOwnOrganization(caller) ? caller : yield* notFound();
  });

export const refuseProjectsMethod = ({ request }: Sent) =>
  Effect.gen(function* refuseCollectionMethod() {
    yield* scopedKeysRefused(yield* adminCaller(request));
    return yield* methodNotAllowed(request.method);
  });

export const refuseProjectMethod = ({ request }: Sent) =>
  Effect.flatMap(adminCaller(request), () =>
    Effect.fail(methodNotAllowed(request.method)),
  );

export const listProjectsAnswer = ({ request }: Sent) =>
  Effect.gen(function* listProjectsRequest() {
    const caller = yield* projectScope(request);
    if (reachesOwnOrganization(caller)) {
      return json(
        yield* projectCollection(new URL(request.originalUrl), caller),
      );
    }
    return request.method === "GET"
      ? json({ count: 0, next: null, previous: null, results: [] })
      : yield* notFound();
  });

export const listOrCreateProjectsAnswer = (sent: Sent) =>
  Effect.gen(function* listOrCreateProjects() {
    const caller = yield* projectScope(sent.request);
    yield* createFirstProject(caller);
    return yield* listProjectsAnswer(sent);
  });

export const createProjectAnswer = ({ request }: Sent) =>
  Effect.flatMap(adminCaller(request), (caller) =>
    newProject(request, new URL(request.originalUrl), caller),
  );

export const getProjectAnswer = ({ request, params }: ProjectRequest) =>
  Effect.flatMap(adminCaller(request), (caller) =>
    projectItem(new URL(request.originalUrl), caller, params.project_id),
  );

export const changeProjectAnswer = ({ request, params }: ProjectRequest) =>
  Effect.flatMap(adminCaller(request), (caller) =>
    changeProject(
      request,
      new URL(request.originalUrl),
      caller,
      params.project_id,
    ),
  );

export const deleteProjectAnswer = ({ request, params }: ProjectRequest) =>
  Effect.flatMap(adminCaller(request), (caller) =>
    removeProject(caller, params.project_id),
  );
