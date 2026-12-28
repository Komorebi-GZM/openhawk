import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { Schema } from "effect";

const Pick = Schema.Tuple([Schema.String, Schema.String, Schema.Unknown]);

export const PickedProperties = Schema.fromJsonString(Schema.Array(Pick));

export type PickedProperties = typeof PickedProperties.Type;

export const propertiesOf = (
  picked: PickedProperties,
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    picked.map(([key, type, value]) => [
      key,
      type === "true" || type === "false" ? type === "true" : value,
    ]),
  );

export const pickedFrom = (properties: SQLWrapper, keys: readonly string[]) =>
  sql`(select json_group_array(json_array(e.key, e.type,
      case when e.type in ('array', 'object') then json(e.value) else e.value end))
    from json_each(${properties}) e
    where e.key in (select value from json_each(${JSON.stringify(keys)})))`;
