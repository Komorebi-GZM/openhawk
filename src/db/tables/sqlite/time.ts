import { sql } from "drizzle-orm";
import { customType } from "drizzle-orm/sqlite-core";
import { Schema } from "effect";

const decodeTimes = Schema.decodeSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

export const time = customType<{ data: Date; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => value.toISOString(),
  fromDriver: (value) => new Date(value),
});

export const times = customType<{ data: Date[]; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) =>
    JSON.stringify(value.map((entry) => entry.toISOString())),
  fromDriver: (value) => decodeTimes(value).map((entry) => new Date(entry)),
});

export const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
