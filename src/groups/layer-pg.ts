import { Effect, Layer, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import { likePattern, Sql } from "../db/pg.ts";
import { GroupReassignment, GroupRow, Groups, GroupTypeRow } from "./groups.ts";
import type { GroupPage, GroupRef } from "./groups.ts";

const columns = (sql: Sql) => sql`
  group_type_index as "groupTypeIndex", group_key as "groupKey",
  group_properties as "groupProperties", created_at as "createdAt",
  (extract(epoch from created_at) * 1000000)::bigint::text as "createdAtUs"
`;

export const GroupsPg = Layer.effect(
  Groups,
  Effect.map(Sql, (sql) =>
    Groups.of({
      types: SqlSchema.findAll({
        Request: Schema.Finite,
        Result: GroupTypeRow,
        execute: (projectId) => sql`
          select group_type as "groupType", group_type_index as "groupTypeIndex",
            created_at as "createdAt"
          from group_type_mappings
          where project_id = ${projectId}
          order by group_type_index
        `,
      }),
      reassignments: SqlSchema.findAll({
        Request: Schema.Finite,
        Result: GroupReassignment,
        execute: (projectId) => sql`
          select group_type_index as index, from_type as "from", to_type as "to",
            to_char(reassigned_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
          from group_type_reassignments where project_id = ${projectId}
          order by reassigned_at
        `,
      }),
      page: ({
        projectId,
        typeIndex,
        keyPart,
        search,
        cursor,
        limit,
      }: GroupPage) =>
        SqlSchema.findAll({
          Request: Schema.Void,
          Result: GroupRow,
          execute: () => sql`
            select ${columns(sql)} from groups
            where project_id = ${projectId} and group_type_index = ${typeIndex}
            ${keyPart === "" ? sql`` : sql`and group_key ilike ${likePattern(keyPart)}`}
            ${
              search === ""
                ? sql``
                : sql`and (group_properties::text ilike ${likePattern(search)}
                    or lower(group_key) = lower(${search}))`
            }
            ${
              cursor === null
                ? sql``
                : sql`and (created_at, group_key) < (
                    to_timestamp(0) + ${cursor.micros} * interval '1 microsecond',
                    ${cursor.key})`
            }
            order by created_at desc, group_key desc
            limit ${limit}
          `,
        })(),
      get: ({ projectId, typeIndex, key }: GroupRef) =>
        SqlSchema.findOneOption({
          Request: Schema.Void,
          Result: GroupRow,
          execute: () => sql`
            select ${columns(sql)} from groups
            where project_id = ${projectId} and group_type_index = ${typeIndex}
              and group_key = ${key}
          `,
        })(),
    }),
  ),
);
