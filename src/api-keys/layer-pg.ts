import { Effect, Layer, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import { Sql } from "../db/pg.ts";
import { ApiKeys, KeyCaller, KeyRecord } from "./api-keys.ts";
import type { KeyChanges, KeySecret, NewKey, OwnedKey } from "./api-keys.ts";

const pgArray = (values: readonly (string | number)[]) =>
  `{${values.map((value) => JSON.stringify(String(value))).join(",")}}`;

const sentArray = (values: readonly (string | number)[] | undefined) =>
  values === undefined ? null : pgArray(values);

export const ApiKeysPg = Layer.effect(
  ApiKeys,
  Effect.map(Sql, (sql) => {
    const columns = sql`
      id::text as id, owner_id as "ownerId", org_id as "orgId",
      name as label, description,
      mask_value as "maskValue", scopes,
      to_jsonb(scoped_teams) as "scopedTeams",
      scoped_organizations as "scopedOrganizations",
      created_at as "createdAt", last_used_at as "lastUsedAt",
      last_rolled_at as "lastRolledAt"
    `;
    const authenticate = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: KeyCaller,
      execute: (hash) => sql`
        with found as (
          select * from api_keys
          where secret_hash = ${hash}
        ),
        touched as (
          update api_keys set last_used_at = now()
          from found
          where api_keys.id = found.id
            and (found.last_used_at is null
              or found.last_used_at < now() - interval '1 hour')
        )
        select id::text as id, owner_id as "ownerId",
          owner_email as "ownerEmail", org_id as "orgId",
          org_name as "orgName", scopes,
          to_jsonb(scoped_teams) as "scopedTeams",
          to_jsonb(scoped_organizations) as "scopedOrganizations"
        from found
      `,
    });
    const list = SqlSchema.findAll({
      Request: Schema.String,
      Result: KeyRecord,
      execute: (ownerId) => sql`
        select ${columns} from api_keys
        where owner_id = ${ownerId}
        order by created_at desc, id desc
      `,
    });
    const count = SqlSchema.findOne({
      Request: Schema.String,
      Result: Schema.Struct({ count: Schema.Finite }),
      execute: (ownerId) => sql`
        select count(*)::int as count from api_keys
        where owner_id = ${ownerId}
      `,
    });
    const get = (id: string, ownerId: string | null) =>
      SqlSchema.findOneOption({
        Request: Schema.Void,
        Result: KeyRecord,
        execute: () => sql`
          select ${columns} from api_keys
          where id = ${id}::bigint
            and (${ownerId}::text is null or owner_id = ${ownerId})
        `,
      })();
    const create = (key: NewKey) =>
      SqlSchema.findOne({
        Request: Schema.Void,
        Result: KeyRecord,
        execute: () => sql`
          insert into api_keys (owner_id, owner_email, org_id, org_name,
            name, description, secret_hash,
            mask_value, scopes, scoped_teams, scoped_organizations)
          values (${key.ownerId}, ${key.ownerEmail}, ${key.orgId},
            ${key.orgName}, ${key.label}, ${key.description},
            ${key.secretHash}, ${key.maskValue},
            ${pgArray(key.scopes)}::text[],
            ${pgArray(key.scopedTeams)}::bigint[],
            ${pgArray(key.scopedOrganizations)}::text[])
          returning ${columns}
        `,
      })();
    const update = (key: OwnedKey & KeyChanges) =>
      SqlSchema.findOne({
        Request: Schema.Void,
        Result: KeyRecord,
        execute: () => sql`
          update api_keys set
            name = coalesce(${key.label ?? null}, name),
            description = case when ${key.description === undefined}
              then description else ${key.description ?? null} end,
            scopes = coalesce(${sentArray(key.scopes)}::text[], scopes),
            scoped_teams = coalesce(
              ${sentArray(key.scopedTeams)}::bigint[], scoped_teams),
            scoped_organizations = coalesce(
              ${sentArray(key.scopedOrganizations)}::text[],
              scoped_organizations)
          where id = ${key.id}::bigint and owner_id = ${key.ownerId}
          returning ${columns}
        `,
      })();
    const roll = (key: OwnedKey & KeySecret) =>
      SqlSchema.findOne({
        Request: Schema.Void,
        Result: KeyRecord,
        execute: () => sql`
          update api_keys set secret_hash = ${key.secretHash},
            mask_value = ${key.maskValue}, last_rolled_at = now()
          where id = ${key.id}::bigint and owner_id = ${key.ownerId}
          returning ${columns}
        `,
      })();
    const remove = (key: OwnedKey) =>
      Effect.asVoid(sql`
        delete from api_keys
        where id = ${key.id}::bigint and owner_id = ${key.ownerId}
      `);
    return ApiKeys.of({
      authenticate,
      list,
      count: (ownerId) => Effect.map(count(ownerId), (row) => row.count),
      get,
      create,
      update,
      roll,
      remove,
    });
  }),
);
