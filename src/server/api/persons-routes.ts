import { Effect, Option, Schema, SchemaGetter } from "effect";
import type { HttpServerRequest } from "effect/http";

import type { DeleteFlags } from "../../fold/fold.ts";
import type { PersonSearch } from "../../persons/persons.ts";
import { cleanText } from "../lib/clean-text.ts";
import { parseUuid } from "../lib/ids.ts";
import type { ListedPerson as ListedPersonSchema } from "./api-schemas.ts";
import { isDeletableDistinctId } from "./api-schemas.ts";
import {
  bodyDecoder,
  JsonFormat,
  queryDecoder,
  saying,
  Text,
} from "./decoding.ts";
import { truthy } from "./drf.ts";
import type { ProjectCaller } from "./envelope.ts";
import { invalidInput, notFound } from "./errors.ts";
import { readJson } from "./json-body.ts";
import { PageFields, pageOf, searchOf, textParams } from "./pagination.ts";
import { deletePersons } from "./person-deletion.ts";
import { PersonPropertyFilter } from "./person-filter-schema.ts";
import {
  personFilters,
  readablePattern,
  tooLongFilter,
} from "./person-filters.ts";
import type { ListedPerson } from "./persons.ts";
import {
  exactIdentifierHits,
  personById,
  personCount,
  personPage,
} from "./persons.ts";
import { wakeWhileEmpty, wantsWholeList } from "./wake-while-empty.ts";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const MAX_BULK = 1000;

export const ListPersonsQuery = Schema.Struct({
  ...PageFields,
  distinct_id: Schema.optionalKey(
    Schema.String.annotate({
      description: "Only the person with this distinct ID, matched exactly.",
    }),
  ),
  email: Schema.optionalKey(
    Schema.String.annotate({
      description: "Only persons whose email property is exactly this.",
    }),
  ),
  search: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "A full email, person UUID or distinct ID matches exactly; any other text matches part of the email, name, UUID or a distinct ID.",
    }),
  ),
  properties: Schema.optionalKey(
    Schema.Array(PersonPropertyFilter).annotate({
      description:
        "Only persons whose properties pass every filter, e.g. [{key: 'plan', value: 'pro', operator: 'exact', type: 'person'}].",
    }),
  ),
  include_matched_fields: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Tag each search result with matched_fields, the searched fields the term was found in.",
    }),
  ),
  include_total: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Also answer count, the number of matching persons.",
    }),
  ),
});
export type ListPersonsQuery = typeof ListPersonsQuery.Type;

const INTEGER = /^(?:\s*[-+]?\d+(?:_\d+)*\s*)?$/u;
const TRUE_TEXT = new Set(["true", "1", "yes", "on", "t", "y"]);

const decodeList = queryDecoder(
  Schema.Struct({
    format: JsonFormat,
    limit: Text,
    offset: Text,
    properties: Text,
    distinct_id: Text,
    email: Text,
    search: Text,
    include_matched_fields: Text,
    include_total: Text,
  }).check(
    Schema.makeFilter((query) =>
      (["limit", "offset"] as const)
        .filter((name) => !INTEGER.test(query[name] ?? ""))
        .map((name) => `'${name}' must be an integer`)
        .at(0),
    ),
  ),
);

const pageNumber = (text = "") => Number(text.replaceAll("_", ""));

const listQuery = (url: URL) =>
  Effect.gen(function* readListQuery() {
    const { format: _format, ...sent } = yield* decodeList(searchOf(url));
    const limit = pageNumber(sent.limit);
    const offset = pageNumber(sent.offset);
    const query: ListPersonsQuery = {
      ...(limit > 0 ? { limit } : {}),
      ...(offset > 0 ? { offset } : {}),
      ...textParams(sent, ["distinct_id", "email", "search"]),
      properties: yield* personFilters(sent.properties ?? ""),
      include_matched_fields: TRUE_TEXT.has(
        sent.include_matched_fields?.toLowerCase() ?? "",
      ),
      include_total: sent.include_total !== undefined,
    };
    return query;
  });

const OFFSET = /(?<key>[&?]offset=)\d+/u;

const pageLinkAt = (base: URL, offset: number): string => {
  const url = base.href;
  if (offset === 0) {
    return url;
  }
  return OFFSET.test(url)
    ? url.replace(OFFSET, `$<key>${offset}`)
    : `${url}${url.includes("?") ? "&" : "?"}offset=${offset}`;
};

const EMAIL_KEYS = ["email", "Email"];

const holds = (value: unknown, needle: string): boolean => {
  if (typeof value === "string") {
    return value.toLowerCase().includes(needle);
  }
  const empty =
    value === undefined || value === null || value === 0 || value === false;
  return !empty && JSON.stringify(value).toLowerCase().includes(needle);
};

type MatchedField = NonNullable<
  (typeof ListedPersonSchema.Type)["matched_fields"]
>[number];

const matchedFields = (
  term: string,
  person: ListedPerson,
  known: readonly string[],
): MatchedField[] => {
  const needle = term.toLowerCase();
  const { properties } = person;
  const checks: readonly (readonly [MatchedField, boolean])[] = [
    [
      "distinct_id",
      person.distinct_ids.some((id) => id.toLowerCase().includes(needle)),
    ],
    ["email", EMAIL_KEYS.some((key) => holds(properties[key], needle))],
    ["name", holds(properties["name"], needle)],
    ["id", person.id.toLowerCase().includes(needle)],
  ];
  return checks
    .filter(([field, found]) => found || known.includes(field))
    .map(([field]) => field);
};

const withMatchedFields = (
  person: ListedPerson,
  term: string,
  known: readonly string[],
) => ({ ...person, matched_fields: matchedFields(term, person, known) });

const COMPLETE_EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/u;

export const listPersons = (
  projectId: number,
  query: ListPersonsQuery,
  base: URL,
) =>
  Effect.gen(function* listRequest() {
    const { limit, offset } = pageOf(query, DEFAULT_LIMIT, MAX_LIMIT);
    const properties = query.properties ?? [];
    const term = cleanText(query.search ?? "").trim();
    if (term.length > 1024) {
      return yield* invalidInput(
        "Search terms can contain at most 1024 characters.",
        "search",
      );
    }
    if (properties.some((filter) => tooLongFilter(filter))) {
      return yield* invalidInput(
        "Property filter values can contain at most 1024 characters.",
        "properties",
      );
    }
    const tagged = query.include_matched_fields === true;
    const fromIdentifier =
      properties.length === 0 &&
      (query.email ?? "") === "" &&
      (offset === 0 || tagged);
    const distinctId = cleanText(query.distinct_id ?? "") || undefined;
    const options = {
      distinctId,
      email: cleanText(query.email ?? "") || undefined,
      properties,
      limit,
      offset,
    };
    let search: PersonSearch | undefined;
    let hits = new Map<string, string[]>();
    let hasNext: boolean | undefined;
    if (distinctId !== undefined && term === "" && fromIdentifier) {
      hasNext = false;
    } else if (distinctId === undefined && term !== "") {
      hits = fromIdentifier
        ? yield* exactIdentifierHits(projectId, term)
        : hits;
      if (hits.size > 0 && tagged && COMPLETE_EMAIL.test(term)) {
        search = { kind: "idsThenContaining", ids: [...hits.keys()], term };
      } else if (hits.size > 0) {
        search = { kind: "ids", ids: [...hits.keys()] };
        hasNext = hits.size > offset + limit;
      } else {
        search = { kind: "partial", term };
      }
    } else if (term !== "") {
      search = { kind: "partial", term };
    }
    const filter = { ...options, search };
    const results = yield* readablePattern(personPage(projectId, filter));
    const count =
      query.include_total === true
        ? yield* readablePattern(personCount(projectId, filter))
        : undefined;
    const tagTerm = tagged && term !== "" ? term : undefined;
    return {
      next:
        (hasNext ?? results.length >= limit)
          ? pageLinkAt(base, offset + limit)
          : null,
      previous: offset - limit >= 0 ? pageLinkAt(base, offset - limit) : null,
      ...(count === undefined ? {} : { count }),
      results:
        tagTerm === undefined
          ? results
          : results.map((person) =>
              withMatchedFields(person, tagTerm, hits.get(person.uuid) ?? []),
            ),
    };
  });

const PYTHON_INT = /^\s*[-+]?\d+(?:_\d+)*\s*$/u;

const personKey = (id: string) => {
  const uuid = parseUuid(id);
  if (uuid !== undefined) {
    return Effect.succeed(uuid);
  }
  if (PYTHON_INT.test(id)) {
    return Effect.succeed(String(Number(id.replaceAll("_", "").trim())));
  }
  return Effect.fail(
    invalidInput(
      `The ID provided does not look like a personID. If you are using a distinctId, please use /persons?distinct_id=${id} instead.`,
    ),
  );
};

const findPerson = (projectId: number, id: string) =>
  Effect.gen(function* findPersonByKey() {
    const person = yield* personById(projectId, yield* personKey(id));
    if (Option.isNone(person)) {
      return yield* notFound();
    }
    return person.value;
  });

export const retrievePerson = findPerson;

const destroy = (projectId: number, id: string, url: URL) =>
  Effect.gen(function* destroyRequest() {
    const person = yield* findPerson(projectId, id);
    const flags: DeleteFlags = {
      deleteEvents: url.searchParams.has("delete_events"),
      deleteRecordings: url.searchParams.has("delete_recordings"),
      keepPerson: url.searchParams.has("keep_person"),
    };
    const summary = yield* deletePersons(
      projectId,
      { ids: [person.uuid] },
      flags,
    );
    return yield* summary.persons_found === 0
      ? Effect.fail(notFound())
      : Effect.void;
  });

const Flag = Schema.optionalKey(
  Schema.Unknown.pipe(
    Schema.decodeTo(Schema.Boolean, {
      decode: SchemaGetter.transform(truthy),
      encode: SchemaGetter.passthrough(),
    }),
  ),
);
const Ids = Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String)));

const decodeBulk = bodyDecoder(
  Schema.Struct({
    ids: Ids,
    distinct_ids: Ids,
    delete_events: Flag,
    delete_recordings: Flag,
    keep_person: Flag,
  }).pipe(
    saying("ids and distinct_ids must be lists of strings."),
    Schema.check(
      Schema.makeFilter(({ ids: given, distinct_ids: distinctIds }) => {
        const ids = given?.length ?? 0;
        const others = distinctIds?.length ?? 0;
        if (ids > 0 && others > 0) {
          return "You must provide either distinct_ids or ids, not both";
        }
        if (Math.max(ids, others) > MAX_BULK) {
          return `You can only pass ${MAX_BULK} ${ids > 0 ? "ids" : "distinct_ids"} in one call`;
        }
        if (ids + others === 0) {
          return "You need to specify either distinct_ids or ids";
        }
        return distinctIds?.every((id) => isDeletableDistinctId(id)) === false
          ? "distinct_ids must be non-empty, non-blank, well-formed strings without NUL characters"
          : undefined;
      }),
    ),
  ),
);

export const bulkDeletePersons = (projectId: number, given: unknown) =>
  Effect.flatMap(decodeBulk(given), (body) =>
    deletePersons(
      projectId,
      { ids: body.ids ?? [], distinctIds: body.distinct_ids ?? [] },
      {
        deleteEvents: body.delete_events ?? false,
        deleteRecordings: body.delete_recordings ?? false,
        keepPerson: body.keep_person ?? false,
      },
    ),
  );

type Project = ProjectCaller["Service"];

interface PersonRequest {
  readonly params: { readonly id: string };
}

export const listPersonsAnswer = (
  _request: unknown,
  { caller, projectId, url }: Project,
) =>
  Effect.gen(function* listPersonsRequest() {
    const page = yield* listPersons(projectId, yield* listQuery(url), url);
    yield* wakeWhileEmpty(
      caller,
      page.results.length === 0 && wantsWholeList(url),
    );
    return page;
  });

export const bulkDeletePersonsAnswer = (
  { request }: { readonly request: HttpServerRequest.HttpServerRequest },
  { projectId }: Project,
) =>
  Effect.flatMap(readJson(request), (body) =>
    bulkDeletePersons(projectId, body),
  );

export const getPersonAnswer = (
  { params }: PersonRequest,
  { projectId }: Project,
) => retrievePerson(projectId, params.id);

export const deletePersonAnswer = (
  { params }: PersonRequest,
  { projectId, url }: Project,
) => destroy(projectId, params.id, url);
