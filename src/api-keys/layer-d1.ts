import { and, desc, eq, sql } from "drizzle-orm";
import { Array, Effect, Layer, Option, Schema } from "effect";

import { D1 } from "../db/d1.ts";
import { apiKeys } from "../db/tables/sqlite/core.ts";
import { now } from "../db/tables/sqlite/time.ts";
import { ApiKeys, KeyCaller, KeyRecord } from "./api-keys.ts";
import type { OwnedKey } from "./api-keys.ts";

const id = sql`cast(${apiKeys.id} as text)`.mapWith(String).as("key_id");

const record = {
  id,
  ownerId: apiKeys.ownerId,
  orgId: apiKeys.orgId,
  label: apiKeys.name,
  description: apiKeys.description,
  maskValue: apiKeys.maskValue,
  scopes: apiKeys.scopes,
  scopedTeams: apiKeys.scopedTeams,
  scopedOrganizations: apiKeys.scopedOrganizations,
  createdAt: apiKeys.createdAt,
  lastUsedAt: apiKeys.lastUsedAt,
  lastRolledAt: apiKeys.lastRolledAt,
};

const caller = {
  id,
  ownerId: apiKeys.ownerId,
  ownerEmail: apiKeys.ownerEmail,
  orgId: apiKeys.orgId,
  orgName: apiKeys.orgName,
  scopes: apiKeys.scopes,
  scopedTeams: apiKeys.scopedTeams,
  scopedOrganizations: apiKeys.scopedOrganizations,
};

const owned = (key: OwnedKey) =>
  and(eq(apiKeys.id, Number(key.id)), eq(apiKeys.ownerId, key.ownerId));

const idle = sql`(${apiKeys.lastUsedAt} is null
  or ${apiKeys.lastUsedAt} < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour'))`;

export const ApiKeysD1 = Layer.effect(
  ApiKeys,
  Effect.map(D1, ({ db, rows }) => {
    const one = (query: Parameters<typeof rows>[1]) =>
      Effect.flatMap(rows(KeyRecord, query), (found) =>
        Effect.fromOption(Array.head(found)),
      );
    const change = (
      key: OwnedKey,
      values: Parameters<
        ReturnType<typeof db.update<typeof apiKeys>>["set"]
      >[0],
    ) =>
      one(db.update(apiKeys).set(values).where(owned(key)).returning(record));
    return ApiKeys.of({
      authenticate: (secretHash) =>
        Effect.gen(function* () {
          const found = yield* rows(
            Schema.Struct({ ...KeyCaller.fields, idle: Schema.Boolean }),
            db
              .select({ ...caller, idle: idle.mapWith(Boolean).as("idle") })
              .from(apiKeys)
              .where(eq(apiKeys.secretHash, secretHash)),
          );
          const key = Array.head(found);
          if (Option.isSome(key) && key.value.idle) {
            yield* rows(
              Schema.Unknown,
              db
                .update(apiKeys)
                .set({ lastUsedAt: now })
                .where(and(eq(apiKeys.secretHash, secretHash), idle))
                .returning({ id }),
            );
          }
          return Option.map(key, ({ idle: _idle, ...rest }) => rest);
        }),
      list: (ownerId) =>
        rows(
          KeyRecord,
          db
            .select(record)
            .from(apiKeys)
            .where(eq(apiKeys.ownerId, ownerId))
            .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id)),
        ),
      count: (ownerId) =>
        Effect.map(
          rows(
            Schema.Struct({ id: Schema.String }),
            db.select({ id }).from(apiKeys).where(eq(apiKeys.ownerId, ownerId)),
          ),
          (found) => found.length,
        ),
      get: (keyId, ownerId) =>
        Effect.map(
          rows(
            KeyRecord,
            db
              .select(record)
              .from(apiKeys)
              .where(
                ownerId === null
                  ? eq(apiKeys.id, Number(keyId))
                  : owned({ id: keyId, ownerId }),
              ),
          ),
          Array.head,
        ),
      create: (key) =>
        one(
          db
            .insert(apiKeys)
            .values({
              name: key.label,
              description: key.description,
              scopes: [...key.scopes],
              scopedTeams: [...key.scopedTeams],
              scopedOrganizations: [...key.scopedOrganizations],
              ownerId: key.ownerId,
              ownerEmail: key.ownerEmail,
              orgId: key.orgId,
              orgName: key.orgName,
              secretHash: key.secretHash,
              maskValue: key.maskValue,
            })
            .returning(record),
        ),
      update: (key) =>
        change(key, {
          name: key.label ?? apiKeys.name,
          description:
            key.description === undefined
              ? apiKeys.description
              : key.description,
          scopes: key.scopes === undefined ? apiKeys.scopes : [...key.scopes],
          scopedTeams:
            key.scopedTeams === undefined
              ? apiKeys.scopedTeams
              : [...key.scopedTeams],
          scopedOrganizations:
            key.scopedOrganizations === undefined
              ? apiKeys.scopedOrganizations
              : [...key.scopedOrganizations],
        }),
      roll: (key) =>
        change(key, {
          secretHash: key.secretHash,
          maskValue: key.maskValue,
          lastRolledAt: now,
        }),
      remove: (key) =>
        Effect.asVoid(
          rows(
            Schema.Unknown,
            db.delete(apiKeys).where(owned(key)).returning({ id }),
          ),
        ),
    });
  }),
);
