import {
  DateTime,
  Effect,
  Option,
  Schema,
  SchemaGetter,
  SchemaTransformation,
} from "effect";

import { Groups } from "../../groups/groups.ts";
import type { GroupRow, GroupTypeRow } from "../../groups/groups.ts";
import { cleanText } from "../lib/clean-text.ts";
import { matches } from "../lib/ids.ts";
import { postHogIsoAt } from "../lib/time.ts";
import type { ProjectCaller } from "./envelope.ts";
import { invalidInput, notFound } from "./errors.ts";
import type { Queried } from "./pagination.ts";
import { textParams } from "./pagination.ts";
import { orTimedOut } from "./query-slots.ts";
import { iso, storedProperties } from "./row-schemas.ts";

const PAGE_SIZE = 100;
const TOO_MANY_TO_SEARCH =
  "This project has too many groups of this type to search them all in time, so there may be matches that weren't found. To find one group, ask groups/find for its exact group_key.";

const toGroup = (row: GroupRow) => ({
  group_type_index: row.groupTypeIndex,
  group_key: row.groupKey,
  group_properties: storedProperties(row.groupProperties),
  created_at: iso(row.createdAt),
});

const toListedGroup = (row: GroupRow) => ({
  ...toGroup(row),
  created_at: postHogIsoAt(
    Math.floor(DateTime.toEpochMillis(row.createdAt) / 1000) * 1000,
  ),
});

const toGroupType = (row: GroupTypeRow) => ({
  group_type: row.groupType,
  group_type_index: row.groupTypeIndex,
  name_singular: null,
  name_plural: null,
  detail_dashboard: null,
  default_columns: null,
  created_at: iso(row.createdAt),
});

const isIntegerText = matches(Schema.String.check(Schema.isStringBigInt()));

const typeIndexOf = (missing: string, param = "") => {
  if (param === "") {
    return Effect.fail(invalidInput(missing));
  }
  return isIntegerText(param)
    ? Effect.succeed(Number(param))
    : Effect.fail(invalidInput("A valid integer is required."));
};

const CURSOR_CREATED_AT = "c";
const CURSOR_GROUP_KEY = "k";
const Cursor = Schema.Struct({
  [CURSOR_CREATED_AT]: Schema.Finite,
  [CURSOR_GROUP_KEY]: Schema.String,
});
const CursorText = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.makeTransformation({
      decode: SchemaGetter.decodeBase64UrlString(),
      encode: SchemaGetter.encodeBase64Url({ padding: true }),
    }),
  ),
);
const CursorParam = CursorText.pipe(
  Schema.decodeTo(Schema.fromJsonString(Cursor)),
);
const decodeCursor = Schema.decodeUnknownOption(CursorParam);
const encodeCursorParam = Schema.encodeSync(CursorParam);

const encodeCursor = (row: GroupRow): string =>
  encodeCursorParam({
    [CURSOR_CREATED_AT]: Number(row.createdAtUs),
    [CURSOR_GROUP_KEY]: row.groupKey,
  });

interface CursorPosition {
  readonly micros: number;
  readonly key: string;
}

const ASCII_WHITESPACE = /[\t\n\f\r ]/gu;

const parseCursor = (cursor: string): CursorPosition | null => {
  const decoded = decodeCursor(
    cursor
      .replaceAll(ASCII_WHITESPACE, "")
      .replaceAll("+", "-")
      .replaceAll("/", "_"),
  );
  if (Option.isNone(decoded)) {
    return null;
  }
  const micros = decoded.value[CURSOR_CREATED_AT];
  return Number.isSafeInteger(micros)
    ? { micros, key: decoded.value[CURSOR_GROUP_KEY] }
    : null;
};

const GroupTypeIndex = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
).annotate({
  description: "The group type's index, from the group types list.",
});

export const ListGroupsQuery = Schema.Struct({
  group_type_index: GroupTypeIndex,
  search: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Search the group name: text found in the group's properties, or the whole group key in any case.",
    }),
  ),
  group_key: Schema.optionalKey(
    Schema.String.annotate({ description: "Part of the group key." }),
  ),
  cursor: Schema.optionalKey(
    Schema.String.annotate({
      description: "The cursor from the previous page's next link.",
    }),
  ),
});
export type ListGroupsQuery = typeof ListGroupsQuery.Type;

export const FindGroupQuery = Schema.Struct({
  group_type_index: GroupTypeIndex,
  group_key: Schema.String.annotate({ description: "The exact group key." }),
  skip_create_notebook: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Accepted for PostHog compatibility. OpenHawk has no notebooks, so it never creates one and notebook is always null.",
    }),
  ),
});
export type FindGroupQuery = typeof FindGroupQuery.Type;

export const listGroupTypes = (projectId: number) =>
  Effect.gen(function* listTypes() {
    const rows = yield* (yield* Groups).types(projectId);
    return rows.map((row) => toGroupType(row));
  });

export const listGroups = (
  projectId: number,
  query: ListGroupsQuery,
  base: URL,
) =>
  Effect.gen(function* listGroupsPage() {
    const rows = yield* (yield* Groups)
      .page({
        projectId,
        typeIndex: query.group_type_index,
        keyPart: cleanText(query.group_key ?? ""),
        search: cleanText(query.search ?? ""),
        cursor: parseCursor(query.cursor ?? ""),
        limit: PAGE_SIZE + 1,
      })
      .pipe(orTimedOut(TOO_MANY_TO_SEARCH));
    const page = rows.slice(0, PAGE_SIZE);
    const last = page.at(-1);
    let next: string | null = null;
    if (rows.length > PAGE_SIZE && last !== undefined) {
      const link = new URL(base);
      link.searchParams.set("cursor", encodeCursor(last));
      next = link.toString();
    }
    return {
      next,
      previous: null,
      results: page.map((row) => toListedGroup(row)),
    };
  });

export const findGroup = (projectId: number, query: FindGroupQuery) =>
  Effect.gen(function* findOneGroup() {
    if (query.group_key === "") {
      return yield* invalidInput("This query parameter is required.");
    }
    const row = yield* (yield* Groups).get({
      projectId,
      typeIndex: query.group_type_index,
      key: cleanText(query.group_key),
    });
    return Option.isNone(row)
      ? yield* notFound()
      : { ...toGroup(row.value), notebook: null };
  });

type Project = ProjectCaller["Service"];

export const listGroupTypesAnswer = (
  _request: unknown,
  { projectId }: Project,
) => listGroupTypes(projectId);

export const listGroupsAnswer = (
  { query }: Queried<"group_type_index" | "search" | "group_key" | "cursor">,
  { projectId, url }: Project,
) =>
  Effect.gen(function* listGroupsRequest() {
    const typeIndex = yield* typeIndexOf(
      "You must pass ?group_type_index= in this URL. To get a list of valid group types, call /api/:project_id/groups_types/.",
      query.group_type_index,
    );
    return yield* listGroups(
      projectId,
      {
        group_type_index: typeIndex,
        ...textParams(query, ["search", "group_key", "cursor"]),
      },
      url,
    );
  });

export const findGroupAnswer = (
  { query }: Queried<"group_type_index" | "group_key">,
  { projectId }: Project,
) =>
  Effect.gen(function* findGroupRequest() {
    const typeIndex = yield* typeIndexOf(
      "This query parameter is required.",
      query.group_type_index,
    );
    return yield* findGroup(projectId, {
      group_type_index: typeIndex,
      group_key: query.group_key ?? "",
    });
  });
