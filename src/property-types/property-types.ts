import { Context, Schema } from "effect";
import type { Effect } from "effect";

import type { QueryFailure } from "../db/failure.ts";

export const PropertyType = Schema.Literals([
  "Boolean",
  "DateTime",
  "Numeric",
  "String",
]);
export type PropertyType = typeof PropertyType.Type;

export const PropertyTypeRow = Schema.Struct({
  name: Schema.String,
  type: PropertyType,
});

export type TypedProperties = ReadonlyMap<string, PropertyType>;

export const typedProperties = (
  rows: readonly (typeof PropertyTypeRow.Type)[],
): TypedProperties => new Map(rows.map(({ name, type }) => [name, type]));

export class PropertyTypes extends Context.Service<
  PropertyTypes,
  {
    readonly of: (
      projectId: number,
      names: readonly string[],
    ) => Effect.Effect<TypedProperties, QueryFailure>;
  }
>()("openhawk/PropertyTypes") {}
