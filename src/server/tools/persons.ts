import { Effect, Schema } from "effect";

import {
  findGroup,
  FindGroupQuery,
  listGroups,
  ListGroupsQuery,
  listGroupTypes,
} from "../api/groups.ts";
import {
  bulkDeletePersons,
  listPersons,
  ListPersonsQuery,
  retrievePerson,
} from "../api/persons-routes.ts";
import { only } from "./response.ts";
import type { ToolBuilder } from "./run.ts";
import { linkTo, pageUrl } from "./run.ts";

const { distinct_id, email, search, offset } = ListPersonsQuery.fields;

const LISTED_FIELDS = [
  "id",
  "uuid",
  "name",
  "distinct_ids",
  "properties.email",
  "properties.$email",
  "properties.$geoip_country_code",
  "created_at",
  "last_seen_at",
];

const PERSON_FIELDS = [
  "id",
  "uuid",
  "name",
  "properties",
  "distinct_ids",
  "created_at",
  "last_seen_at",
];

const personIds = (description: string) =>
  Schema.optionalKey(Schema.Array(Schema.String).annotate({ description }));

const flag = (description: string) =>
  Schema.optionalKey(Schema.Boolean.annotate({ description, default: false }));

export const personTools = (tool: ToolBuilder) => ({
  persons_list: tool.project({
    title: "List persons",
    description:
      "List persons, the users or customers of the product, in the current project. Use this to find out who a user is. Supports search by email (full text) or distinct ID (exact match), and filtering by email or distinct_id query parameters. Returns paginated results with distinct IDs and each person's email and country. Use `persons_retrieve` for all of a person's properties.",
    risk: "read",
    input: {
      distinct_id,
      email,
      search,
      offset,
      limit: Schema.optionalKey(
        Schema.Int.check(
          Schema.isBetween({ minimum: 1, maximum: 1000 }),
        ).annotate({
          description:
            "Number of results to return per page (max 1000). Defaults to 100.",
        }),
      ),
    },
    run: (query, { id, context }) =>
      Effect.map(
        listPersons(id, query, linkTo(context, id, "persons/", query)),
        (page) => ({
          ...page,
          results: page.results.map((person) => only(person, LISTED_FIELDS)),
          _posthogUrl: pageUrl(context, id, "/people"),
        }),
      ),
  }),
  persons_retrieve: tool.project({
    title: "Get person",
    description:
      "Retrieve a single person by numeric ID or UUID. Returns the person's properties, distinct IDs, and metadata.",
    risk: "read",
    input: {
      id: Schema.String.annotate({
        description: "The person's numeric ID or UUID.",
      }),
    },
    run: (args, { id, context }) =>
      Effect.map(retrievePerson(id, args.id), (person) => ({
        ...only(person, PERSON_FIELDS),
        _posthogUrl: pageUrl(context, id, `/people/${person.uuid}`),
      })),
  }),
  persons_bulk_delete: tool.project({
    title: "Bulk delete persons",
    description:
      "Delete up to 1000 persons by person UUIDs or distinct IDs. Optionally delete associated events and recordings. Pass either `ids` (person UUIDs) or `distinct_ids`. Persons and recordings are deleted at once, and recording files that can't be removed at once are removed later. Deleted events are hidden at once and erased from storage, usually within 16 days. This operation is irreversible.",
    risk: "write",
    destructive: true,
    input: {
      ids: personIds("Person UUIDs to delete, at most 1000."),
      distinct_ids: personIds("Distinct IDs of the persons to delete."),
      delete_events: flag("If true, also delete all events of these persons."),
      delete_recordings: flag(
        "If true, also delete all recordings of these persons.",
      ),
      keep_person: flag(
        "If true, keep the persons and delete only the events or recordings asked for.",
      ),
    },
    run: (body, { id }) => bulkDeletePersons(id, body),
  }),
  groups_types_list: tool.project({
    title: "List group types",
    description:
      "List this project's group types, such as company or organization, their indices, and display names. Use the returned index with group operations.",
    risk: "read",
    input: {},
    run: (_args, { id, context }) =>
      Effect.map(listGroupTypes(id), (results) => ({
        results,
        _posthogUrl: pageUrl(context, id),
      })),
  }),
  groups_list: tool.project({
    title: "List groups",
    description:
      "List groups, such as companies or organizations, for a group type. Call groups_types_list first to find valid group type indices. You can filter by a partial group key or search term, and use the cursor from the next URL to fetch another page.",
    risk: "read",
    input: ListGroupsQuery.fields,
    run: (query, { id, context }) =>
      listGroups(
        id,
        query,
        linkTo(context, id, "groups/", {
          group_type_index: query.group_type_index,
          search: query.search,
          group_key: query.group_key,
        }),
      ),
  }),
  groups_find: tool.project({
    title: "Find a group",
    description:
      "Find a group, such as one company, by its exact group type index and key. Call groups_types_list first to find valid group type indices. This lookup does not create a CRM notebook.",
    risk: "read",
    input: FindGroupQuery.fields,
    run: (query, { id }) => findGroup(id, query),
  }),
});
