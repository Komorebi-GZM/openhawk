import { sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { D1, readRows, valuesOf } from "../db/d1.ts";
import {
  PropertyTypeRow,
  PropertyTypes,
  typedProperties,
} from "./property-types.ts";

export const PropertyTypesD1 = Layer.effect(
  PropertyTypes,
  Effect.map(D1, ({ batch }) =>
    PropertyTypes.of({
      of: (projectId, names) =>
        Effect.map(
          readRows(
            batch,
            PropertyTypeRow,
            sql`select name, type from property_types
              where project_id = ${projectId} and name in ${valuesOf(names)}`,
          ),
          typedProperties,
        ),
    }),
  ),
);
