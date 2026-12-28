import { Effect, Layer, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import { Sql, storableText } from "../db/pg.ts";
import {
  PropertyTypeRow,
  PropertyTypes,
  typedProperties,
} from "./property-types.ts";

export const PropertyTypesPg = Layer.effect(
  PropertyTypes,
  Effect.map(Sql, (sql) =>
    PropertyTypes.of({
      of: (projectId, names) =>
        Effect.map(
          SqlSchema.findAll({
            Request: Schema.Void,
            Result: PropertyTypeRow,
            execute: () => sql`
              select name, type from (
                select n.name, (select t.type from property_types t
                  where t.project_id = ${projectId} and t.name = n.name) as type
                from jsonb_array_elements_text(${JSON.stringify(names.map((name) => storableText(name)))}::jsonb) n(name)
              ) found where type is not null
            `,
          })(),
          typedProperties,
        ),
    }),
  ),
);
