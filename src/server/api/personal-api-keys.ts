import { Effect, Option, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";

import { ApiKeys } from "../../api-keys/api-keys.ts";
import type { KeyChanges, KeyRecord } from "../../api-keys/api-keys.ts";
import { Projects } from "../../projects/projects.ts";
import { isProjectIdText } from "../lib/ids.ts";
import type { Caller } from "./auth.ts";
import { authenticate, firstProject, hashSecret, mintSecret } from "./auth.ts";
import { jsonObject } from "./drf-body.ts";
import {
  charField,
  fieldError,
  listField,
  optionalText,
  required,
} from "./drf.ts";
import {
  invalidInput,
  invalidKey,
  methodNotAllowed,
  notFound,
  permissionDenied,
} from "./errors.ts";
import { iso } from "./row-schemas.ts";
import { SCOPE_OBJECTS } from "./scope-objects.ts";

const KEY_LIMIT = 10;
const MAX_LABEL_LENGTH = 40;
const MAX_DESCRIPTION_LENGTH = 1000;

const isScope = Schema.is(
  Schema.Union([
    Schema.Literal("*"),
    Schema.TemplateLiteral([
      Schema.Literals(SCOPE_OBJECTS),
      ":",
      Schema.Literals(["read", "write"]),
    ]),
  ]),
);

const toKey = (row: KeyRecord, value: string | null = null) =>
  Effect.gen(function* keyBody() {
    const current = yield* firstProject(row.scopedTeams);
    return {
      id: row.id,
      label: row.label,
      description: row.description,
      value,
      mask_value: row.maskValue,
      created_at: iso(row.createdAt),
      last_used_at: row.lastUsedAt === null ? null : iso(row.lastUsedAt),
      scopes: row.scopes,
      scoped_teams: row.scopedTeams,
      scoped_organizations: row.scopedOrganizations,
      last_rolled_at: row.lastRolledAt === null ? null : iso(row.lastRolledAt),
      expires_at: null,
      user_distinct_id: row.ownerId,
      current_organization_id: row.orgId,
      current_team_id: Option.getOrNull(current),
    };
  });

const notForKeys = () =>
  permissionDenied("This action does not support personal API key access");

const readFields = (
  body: Readonly<Record<string, unknown>>,
  partial: boolean,
  orgId: string | null,
) =>
  Effect.gen(function* checkFields() {
    const present = (attr: string) => {
      if (Object.hasOwn(body, attr)) {
        return Effect.succeed(true);
      }
      return partial ? Effect.succeed(false) : Effect.fail(required(attr));
    };
    const label = (yield* present("label"))
      ? yield* charField("label", body["label"], MAX_LABEL_LENGTH)
      : undefined;
    const sent = body["description"];
    const description =
      sent === undefined
        ? undefined
        : yield* optionalText("description", sent, MAX_DESCRIPTION_LENGTH);
    let scopes: KeyChanges["scopes"];
    if (yield* present("scopes")) {
      const items = yield* listField("scopes", body["scopes"]);
      if (items.length === 0) {
        return yield* fieldError(
          "scopes",
          "empty",
          "This list may not be empty.",
        );
      }
      const invalid = items.find((scope) => !isScope(scope));
      if (invalid !== undefined) {
        return yield* fieldError(
          "scopes",
          "invalid_input",
          `Invalid scope: ${typeof invalid === "string" ? invalid : JSON.stringify(invalid)}`,
        );
      }
      scopes = items.filter((scope) => isScope(scope));
    }
    let scopedTeams: KeyChanges["scopedTeams"];
    if (yield* present("scoped_teams")) {
      const items = yield* listField("scoped_teams", body["scoped_teams"]);
      const ids = items.map(Number);
      if (ids.some((id) => !Number.isSafeInteger(id))) {
        return yield* fieldError(
          "scoped_teams",
          "invalid",
          "A valid integer is required.",
        );
      }
      const missing = yield* (yield* Projects).notLive(ids);
      if (missing.length > 0) {
        return yield* fieldError(
          "scoped_teams",
          "invalid_input",
          "You must be a member of all teams that you are scoping the key to.",
        );
      }
      scopedTeams = [...new Set(ids)];
    }
    let scopedOrganizations: KeyChanges["scopedOrganizations"];
    if (yield* present("scoped_organizations")) {
      const items = yield* listField(
        "scoped_organizations",
        body["scoped_organizations"],
      );
      if (items.some((id) => id !== orgId)) {
        return yield* fieldError(
          "scoped_organizations",
          "invalid_input",
          "You must be a member of all organizations that you are scoping the key to.",
        );
      }
      scopedOrganizations = items.filter(
        (id): id is string => typeof id === "string",
      );
    }
    return { label, description, scopes, scopedTeams, scopedOrganizations };
  });

const ownKey = (caller: Caller, id: string) =>
  Effect.gen(function* findOwnKey() {
    const keys = yield* ApiKeys;
    const own = caller.key;
    if (own !== null && id !== "@current" && id !== own.id) {
      return yield* notForKeys();
    }
    const keyId = own?.id ?? id;
    const row = isProjectIdText(keyId)
      ? yield* keys.get(keyId, own === null ? (caller.userId ?? "") : null)
      : Option.none<KeyRecord>();
    return Option.isNone(row) ? yield* notFound() : row.value;
  });

interface Sent {
  readonly request: HttpServerRequest.HttpServerRequest;
}

interface KeyRequest extends Sent {
  readonly params: { readonly id: string };
}

const keyOwner = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* signedInOwner() {
    const caller = yield* authenticate(request);
    return caller.key !== null || caller.userId === null
      ? yield* notForKeys()
      : { caller, ownerId: caller.userId };
  });

export const refuseKeyMethod = ({ request }: Sent) =>
  Effect.flatMap(keyOwner(request), () =>
    Effect.fail(methodNotAllowed(request.method)),
  );

export const listPersonalApiKeys = ({ request }: Sent) =>
  Effect.gen(function* listKeys() {
    const { ownerId } = yield* keyOwner(request);
    const rows = yield* (yield* ApiKeys).list(ownerId);
    return yield* Effect.forEach(rows, (row) => toKey(row));
  });

export const createPersonalApiKey = ({ request }: Sent) =>
  Effect.gen(function* createKey() {
    const keys = yield* ApiKeys;
    const {
      caller: { email, orgId, orgName },
      ownerId,
    } = yield* keyOwner(request);
    const fields = yield* readFields(yield* jsonObject(request), false, orgId);
    if ((yield* keys.count(ownerId)) >= KEY_LIMIT) {
      return yield* invalidInput(
        `You can only have ${KEY_LIMIT} personal API keys. Remove an existing key before creating a new one.`,
      );
    }
    const secret = yield* mintSecret;
    const row = yield* keys.create({
      label: fields.label ?? "",
      description: fields.description ?? null,
      scopes: fields.scopes ?? [],
      scopedTeams: fields.scopedTeams ?? [],
      scopedOrganizations: fields.scopedOrganizations ?? [],
      ownerId,
      ownerEmail: email,
      orgId,
      orgName,
      secretHash: yield* hashSecret(secret.value),
      maskValue: secret.mask,
    });
    return yield* toKey(row, secret.value);
  });

export const getPersonalApiKey = ({ request, params }: KeyRequest) =>
  Effect.gen(function* getKey() {
    const caller = yield* authenticate(request);
    if (caller.key !== null && caller.role === null) {
      return yield* invalidKey();
    }
    return yield* toKey(yield* ownKey(caller, params.id));
  });

export const changePersonalApiKey =
  (partial: boolean) =>
  ({ request, params }: KeyRequest) =>
    Effect.gen(function* changeKey() {
      const { caller, ownerId } = yield* keyOwner(request);
      const row = yield* ownKey(caller, params.id);
      const fields = yield* readFields(
        yield* jsonObject(request),
        partial,
        row.orgId,
      );
      const keys = yield* ApiKeys;
      return yield* toKey(
        yield* keys.update({ ownerId, id: row.id, ...fields }),
      );
    });

export const deletePersonalApiKey = ({ request, params }: KeyRequest) =>
  Effect.gen(function* deleteKey() {
    const { caller, ownerId } = yield* keyOwner(request);
    const { id } = yield* ownKey(caller, params.id);
    yield* (yield* ApiKeys).remove({ ownerId, id });
  });

export const rollPersonalApiKey = ({ request, params }: KeyRequest) =>
  Effect.gen(function* rollKey() {
    const { caller, ownerId } = yield* keyOwner(request);
    const { id } = yield* ownKey(caller, params.id);
    const secret = yield* mintSecret;
    const rolled = yield* (yield* ApiKeys).roll({
      ownerId,
      id,
      secretHash: yield* hashSecret(secret.value),
      maskValue: secret.mask,
    });
    return yield* toKey(rolled, secret.value);
  });
