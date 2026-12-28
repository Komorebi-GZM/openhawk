import type { EveryAppUser } from "@every-app/sdk/server";
import { Effect, Option } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import type { HttpServerRequest } from "effect/http";

import { ApiKeys } from "../../api-keys/api-keys.ts";
import type { KeyCaller } from "../../api-keys/api-keys.ts";
import type { LiveProject } from "../../projects/projects.ts";
import { Projects } from "../../projects/projects.ts";
import { CurrentUser } from "../http/request-services.ts";
import { isProjectIdText } from "../lib/ids.ts";
import {
  invalidKey,
  keyLacksOrganization,
  keyLacksProject,
  missingScope,
  noProjectAccess,
  notFound,
  notAuthenticated,
} from "./errors.ts";
import type { Role } from "./members.ts";
import { Members } from "./members.ts";
import { timezoneOf } from "./relative-dates.ts";

export const hashSecret = (secret: string) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(secret)),
  );

export const mintSecret = Effect.gen(function* mintSecret() {
  const random = yield* SecureRandom.SecureRandom;
  const value = `phx_${Base64Url.encode(yield* random.randomBytes(32))}`;
  return { value, mask: `phx_...${value.slice(-4)}` };
});

const bearer = (
  request: HttpServerRequest.HttpServerRequest,
): string | undefined => {
  const match = /^Bearer\s+(?<key>\S+)\s*$/iu.exec(
    request.headers["authorization"] ?? "",
  );
  return match?.groups?.["key"];
};

const queryKey = (
  request: HttpServerRequest.HttpServerRequest,
): string | undefined =>
  new URL(request.originalUrl).searchParams.get("personal_api_key") ??
  undefined;

export const firstProject = (among: readonly number[]) =>
  Effect.flatMap(Projects, (projects) => projects.firstLive(among)).pipe(
    Effect.map(Option.map(({ id }) => id)),
  );

const inTimezone = ({ id, timezone }: typeof LiveProject.Type) => ({
  projectId: id,
  timezone: timezoneOf(timezone),
});

export interface Caller {
  readonly userId: string | null;
  readonly orgId: string | null;
  readonly orgName: string | null;
  readonly email: string | null;
  readonly name: string;
  readonly role: Role | null;
  readonly key: KeyCaller | null;
}

export const sessionCaller = (user: EveryAppUser): Caller => ({
  userId: user.id,
  orgId: user.orgId,
  orgName: user.orgName ?? null,
  email: user.email,
  name: "",
  role: user.orgRole,
  key: null,
});

export const keyProjects = (key: KeyCaller | null): readonly number[] =>
  key?.scopedTeams ?? [];

export const reachesOwnOrganization = (
  caller: Pick<Caller, "key" | "orgId">,
): boolean => {
  const scoped = caller.key?.scopedOrganizations ?? [];
  return (
    scoped.length === 0 ||
    (caller.orgId !== null && scoped.includes(caller.orgId))
  );
};

const organizationReached = (caller: Caller) => {
  if (reachesOwnOrganization(caller)) {
    return Effect.void;
  }
  return Effect.fail(
    caller.orgId === null
      ? noProjectAccess()
      : keyLacksOrganization(caller.orgId),
  );
};

export const authenticate = Effect.fn("authenticate")(function* authenticate(
  request: HttpServerRequest.HttpServerRequest,
) {
  const secret = bearer(request) ?? queryKey(request);
  if (secret === undefined) {
    const user = yield* CurrentUser;
    if (user === null) {
      return yield* notAuthenticated();
    }
    return sessionCaller(user);
  }
  const found = yield* (yield* ApiKeys).authenticate(yield* hashSecret(secret));
  if (Option.isNone(found)) {
    return yield* invalidKey();
  }
  const key = found.value;
  const member = yield* (yield* Members).member(key.ownerId);
  const caller: Caller = {
    userId: key.ownerId,
    orgId: key.orgId,
    orgName: key.orgName,
    email: Option.match(member, {
      onNone: () => key.ownerEmail,
      onSome: (each) => each.email,
    }),
    name: Option.match(member, {
      onNone: () => "",
      onSome: (each) => each.name,
    }),
    role: Option.match(member, {
      onNone: () => null,
      onSome: (each) => each.role,
    }),
    key,
  };
  return caller;
});

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const scopeFor = (
  request: HttpServerRequest.HttpServerRequest,
  object: string,
): string =>
  object.includes(":")
    ? object
    : `${object}:${READ_METHODS.has(request.method) ? "read" : "write"}`;

const allows = (scopes: readonly string[], scope: string): boolean => {
  const [object] = scope.split(":");
  return (
    scopes.includes("*") ||
    scopes.includes(scope) ||
    (scope.endsWith(":read") && scopes.includes(`${object}:write`))
  );
};

export const requireScope = (caller: Caller, scope: string) =>
  caller.key === null || allows(caller.key.scopes, scope)
    ? Effect.void
    : Effect.fail(missingScope(scope));

export const projectFor = Effect.fn("projectFor")(function* projectFor(
  caller: Caller,
  projectParam: string,
) {
  yield* organizationReached(caller);
  const limits = keyProjects(caller.key);
  if (projectParam === "@current") {
    const current = yield* (yield* Projects).firstLive(limits);
    if (caller.role === null || Option.isNone(current)) {
      return yield* noProjectAccess();
    }
    return inTimezone(current.value);
  }
  const id = isProjectIdText(projectParam) ? Number(projectParam) : null;
  const found = id === null ? Option.none() : yield* (yield* Projects).live(id);
  if (id === null || Option.isNone(found)) {
    return yield* notFound("Project not found.");
  }
  if (limits.length > 0 && !limits.includes(id)) {
    return yield* keyLacksProject(id);
  }
  if (caller.role === null) {
    return yield* noProjectAccess();
  }
  return inTimezone(found.value);
});

export const authorizeCaller = Effect.fn("authorizeCaller")(
  function* authorizeCaller(
    request: HttpServerRequest.HttpServerRequest,
    projectParam: string,
    object: string,
  ) {
    const caller = yield* authenticate(request);
    yield* requireScope(caller, scopeFor(request, object));
    return { caller, ...(yield* projectFor(caller, projectParam)) };
  },
);
