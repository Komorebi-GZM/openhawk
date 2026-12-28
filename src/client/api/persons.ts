import { Effect, Option, Schema } from "effect";

import type { Paging } from "@/client/lib/search-params";
import type { ListedPerson } from "@/server/api/api-schemas";

import { api, queryFamily } from "./atoms.ts";
import { pageFrom } from "./request.ts";

export type Person = typeof ListedPerson.Type;

export const personsAtom = queryFamily(
  ({
    projectId,
    search,
    exact,
    paging,
  }: {
    readonly projectId: number;
    readonly search: string;
    readonly exact: boolean;
    readonly paging: Paging;
  }) =>
    api((client) =>
      client.projects.listPersons({
        params: { project_id: String(projectId) },
        query: {
          limit: String(paging.size),
          offset: String(paging.offset),
          ...(search === ""
            ? {}
            : { [exact ? "distinct_id" : "search"]: search }),
        },
      }),
    ).pipe(Effect.map(pageFrom)),
);

export const personAtom = queryFamily(
  ({
    projectId,
    personId,
  }: {
    readonly projectId: number;
    readonly personId: string;
  }) =>
    api((client) =>
      client.projects.getPerson({
        params: { project_id: String(projectId), id: personId },
      }),
    ),
);

const textOf = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const decodeProperties = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Unknown),
);

const namesOf = (sent: unknown): readonly string[] => {
  const properties = Option.getOrUndefined(decodeProperties(sent));
  return ["email", "name", "username"]
    .map((key) => textOf(properties?.[key]))
    .filter((each) => each !== "");
};

export const nameOf = (
  person:
    | { readonly name: string | null; readonly properties?: unknown }
    | undefined,
): string | undefined => {
  const shown = textOf(person?.name);
  return shown === "" ? namesOf(person?.properties)[0] : shown;
};

const GENERATED_ID = /^[0-9a-f]+(?:-[0-9a-f]+){4}$/iu;

export interface PersonIdentity {
  readonly title: string;
  readonly alias: string;
  readonly anonymous: boolean;
}

export const identityOf = (person: {
  readonly uuid: string;
  readonly name: string;
  readonly distinct_ids: readonly string[];
  readonly is_identified?: boolean;
  readonly properties: Readonly<Record<string, unknown>>;
}): PersonIdentity => {
  const title = nameOf(person) ?? person.uuid;
  const names = namesOf(person.properties);
  return {
    title,
    alias: names.find((each) => each !== title) ?? "",
    anonymous:
      names.length === 0 &&
      !(
        person.is_identified ??
        person.distinct_ids.some((id) => !GENERATED_ID.test(id))
      ),
  };
};

export const lastSeenOf = (person: {
  readonly created_at: string;
  readonly last_seen_at: string | null;
}): string =>
  person.last_seen_at === null ||
  Date.parse(person.last_seen_at) < Date.parse(person.created_at)
    ? person.created_at
    : person.last_seen_at;

const isEmptyValue = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && value.trim() === "") ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0);

const isBuiltIn = (key: string): boolean => key.startsWith("$");

export const propertyRows = (
  properties: Readonly<Record<string, unknown>>,
): readonly (readonly [string, unknown])[] =>
  Object.entries(properties)
    .filter(([, value]) => !isEmptyValue(value))
    .toSorted(
      ([left], [right]) =>
        Number(isBuiltIn(left)) - Number(isBuiltIn(right)) ||
        left.localeCompare(right),
    );
