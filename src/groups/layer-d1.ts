import { and, asc, desc, eq, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Array, DateTime, Effect, Layer, Schema } from "effect";

import { D1, micros, scanPace } from "../db/d1.ts";
import {
  jsonbText,
  lowered,
  mayContain,
  plainPart,
  plainWord,
} from "../db/postgres-text.ts";
import {
  groups,
  groupTypeMappings,
  groupTypeReassignments,
} from "../db/tables/sqlite/core.ts";
import { timeCursor } from "../db/time-cursor.ts";
import { GroupReassignment, GroupRow, Groups, GroupTypeRow } from "./groups.ts";
import type { GroupPage } from "./groups.ts";

const { createdAtUs: _createdAtUs, ...stored } = GroupRow.fields;
const StoredGroup = Schema.Struct(stored);
type StoredGroup = typeof StoredGroup.Type;
const ScannedGroup = Schema.Struct({
  ...stored,
  isLast: Schema.BooleanFromBit,
});

const record = {
  groupTypeIndex: groups.groupTypeIndex,
  groupKey: groups.groupKey,
  groupProperties: groups.groupProperties,
  createdAt: groups.createdAt,
};

const withMicros = (row: StoredGroup): GroupRow => ({
  ...row,
  createdAtUs: String(DateTime.toEpochMillis(row.createdAt) * 1000),
});

const GROUPS_PER_PIECE = 1000;

const passing = ({ keyPart, search }: GroupPage) => {
  const part = lowered(keyPart);
  const term = lowered(search);
  return ({ groupKey, groupProperties }: StoredGroup) => {
    const key = lowered(groupKey);
    return (
      key.includes(part) &&
      (term === "" ||
        key === term ||
        lowered(jsonbText(groupProperties)).includes(term))
    );
  };
};

const mayPass = ({ keyPart, search }: GroupPage) =>
  and(
    keyPart === ""
      ? undefined
      : mayContain(groups.groupKey, plainPart(keyPart)),
    search === ""
      ? undefined
      : or(
          sql`instr(${groups.groupProperties}, ${String.raw`\u`}) > 0`,
          mayContain(groups.groupProperties, plainWord(search)),
          mayContain(groups.groupKey, plainPart(search)),
        ),
  );

export const GroupsD1 = Layer.effect(
  Groups,
  Effect.map(D1, ({ db, rows }) =>
    Groups.of({
      types: (projectId) =>
        rows(
          GroupTypeRow,
          db
            .select({
              groupType: groupTypeMappings.groupType,
              groupTypeIndex: groupTypeMappings.groupTypeIndex,
              createdAt: groupTypeMappings.createdAt,
            })
            .from(groupTypeMappings)
            .where(eq(groupTypeMappings.projectId, projectId))
            .orderBy(asc(groupTypeMappings.groupTypeIndex)),
        ),
      reassignments: (projectId) =>
        rows(
          GroupReassignment,
          db
            .select({
              index: groupTypeReassignments.groupTypeIndex,
              from: groupTypeReassignments.fromType,
              to: groupTypeReassignments.toType,
              at: micros(groupTypeReassignments.reassignedAt)
                .mapWith(String)
                .as("at"),
            })
            .from(groupTypeReassignments)
            .where(eq(groupTypeReassignments.projectId, projectId))
            .orderBy(asc(groupTypeReassignments.reassignedAt)),
        ),
      page: (page) =>
        Effect.gen(function* () {
          const isSearch = page.keyPart !== "" || page.search !== "";
          const pace = yield* scanPace(
            isSearch ? GROUPS_PER_PIECE : page.limit,
          );
          const passes = passing(page);
          const kept = new Map<string, GroupRow>();
          let after: SQL | undefined =
            page.cursor === null
              ? undefined
              : timeCursor(page.cursor.micros / 1000, page.cursor.key);
          do {
            const size = yield* pace;
            const isLast = sql`${groups.groupKey} is (select group_key from piece
              order by created_at desc, group_key desc limit 1 offset ${size - 1})`;
            const piece = db.$with("piece").as(
              db
                .select({ key: groups.groupKey, at: groups.createdAt })
                .from(groups)
                .where(
                  and(
                    eq(groups.projectId, page.projectId),
                    eq(groups.groupTypeIndex, page.typeIndex),
                    after === undefined
                      ? undefined
                      : sql`(${groups.createdAt}, ${groups.groupKey}) < ${after}`,
                  ),
                )
                .orderBy(desc(groups.createdAt), desc(groups.groupKey))
                .limit(size),
            );
            const found: readonly (typeof ScannedGroup.Type)[] = yield* rows(
              ScannedGroup,
              db
                .with(piece)
                .select({ ...record, isLast: isLast.as("is_last") })
                .from(piece)
                .crossJoin(groups)
                .where(
                  and(
                    eq(groups.projectId, page.projectId),
                    eq(groups.groupTypeIndex, page.typeIndex),
                    sql`${groups.groupKey} = ${piece.key}`,
                    isSearch ? or(mayPass(page), isLast) : undefined,
                  ),
                )
                .orderBy(desc(piece.at), desc(piece.key)),
            );
            for (const { isLast: _isLast, ...row } of found) {
              if (passes(row) && !kept.has(row.groupKey)) {
                kept.set(row.groupKey, withMicros(row));
              }
            }
            const last = found.find((row) => row.isLast);
            after =
              last === undefined
                ? undefined
                : timeCursor(
                    DateTime.toEpochMillis(last.createdAt),
                    last.groupKey,
                  );
          } while (after !== undefined && kept.size < page.limit);
          return [...kept.values()].slice(0, page.limit);
        }),
      get: ({ projectId, typeIndex, key }) =>
        Effect.map(
          rows(
            StoredGroup,
            db
              .select(record)
              .from(groups)
              .where(
                and(
                  eq(groups.projectId, projectId),
                  eq(groups.groupTypeIndex, typeIndex),
                  eq(groups.groupKey, key),
                ),
              ),
          ),
          (found) => Array.head(found.map((row) => withMicros(row))),
        ),
    }),
  ),
);
