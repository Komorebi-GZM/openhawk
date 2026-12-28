import { Context, Schema } from "effect";
import type { Effect, Option } from "effect";

import type {
  DatabaseFailure,
  FilterFailure,
  QueryFailure,
  ScanUnfinished,
} from "../db/failure.ts";
import { PersonPropertyFilter } from "../server/api/person-filter-schema.ts";
import { Timestamp } from "../server/api/row-schemas.ts";

export const PersonRow = Schema.Struct({
  id: Schema.String,
  pk: Schema.Int,
  displayNameProperties: Schema.NullOr(Schema.Unknown),
  properties: Schema.Unknown,
  createdAt: Timestamp,
  lastSeenAt: Schema.NullOr(Timestamp),
  isIdentified: Schema.Boolean,
  distinctIds: Schema.Array(Schema.String),
});
export type PersonRow = typeof PersonRow.Type;

const PersonSearch = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("partial"), term: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("ids"),
    ids: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("idsThenContaining"),
    ids: Schema.Array(Schema.String),
    term: Schema.String,
  }),
]);
export type PersonSearch = typeof PersonSearch.Type;

export const PersonFilter = Schema.Struct({
  distinctId: Schema.UndefinedOr(Schema.String),
  email: Schema.UndefinedOr(Schema.String),
  search: Schema.UndefinedOr(PersonSearch),
  properties: Schema.Array(PersonPropertyFilter),
});
export type PersonFilter = typeof PersonFilter.Type;

export interface PersonPage extends PersonFilter {
  readonly limit: number;
  readonly offset: number;
}

export const IdentifierHit = Schema.Struct({
  id: Schema.String,
  field: Schema.String,
});
type IdentifierHit = typeof IdentifierHit.Type;

export const EventPerson = Schema.Struct({
  distinctId: Schema.String,
  person: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  retiredThrough: Schema.NullOr(Schema.String),
});
type EventPerson = typeof EventPerson.Type;

export const KeyEntry = Schema.Struct({
  distinctId: Schema.String,
  key: Schema.NullOr(Schema.String),
  generation: Schema.Finite,
  retired: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        through: Schema.String,
        key: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});
export type KeyEntry = typeof KeyEntry.Type;

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class Persons extends Context.Service<
  Persons,
  {
    readonly page: (
      projectId: number,
      page: PersonPage,
    ) => Effect.Effect<readonly PersonRow[], QueryFailure | FilterFailure>;
    readonly count: (
      projectId: number,
      filter: PersonFilter,
    ) => Effect.Effect<number, DatabaseFailure | FilterFailure>;
    readonly get: (
      projectId: number,
      idOrPk: string,
    ) => Answer<Option.Option<PersonRow>>;
    readonly byDistinctIds: (
      projectId: number,
      distinctIds: readonly string[],
    ) => Answer<readonly PersonRow[]>;
    readonly identifierHits: (
      projectId: number,
      term: string,
    ) => Answer<readonly IdentifierHit[]>;
    readonly eventKey: (
      projectId: number,
      idOrPk: string,
    ) => Answer<Option.Option<string>>;
    readonly eventPeople: (
      projectId: number,
      distinctIds: readonly string[],
    ) => Answer<readonly EventPerson[]>;
    readonly generations: (
      projectId: number,
      distinctIds: readonly string[],
    ) => Answer<ReadonlyMap<string, number>>;
    readonly keyEntries: (
      projectId: number,
      limit: number,
    ) => Effect.Effect<readonly KeyEntry[], QueryFailure | ScanUnfinished>;
    readonly keysOf: (
      projectId: number,
      ids: readonly string[],
    ) => Answer<ReadonlyMap<string, string>>;
  }
>()("openhawk/Persons") {}
