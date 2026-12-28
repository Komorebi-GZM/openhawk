import type { Engine } from "../hawkql/printer.ts";
import type { IdentityBuildRow } from "../storage/identity-build.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { STREAM_FIELDS } from "../storage/stream-record.ts";

const TYPES: Readonly<Record<string, string>> = {
  int64: "BIGINT",
  string: "VARCHAR",
  timestamp: "TIMESTAMP",
  bool: "BOOLEAN",
};

const BUILD_FIELDS = [
  { name: "project_id", type: "int64" },
  { name: "build_id", type: "string" },
  { name: "batch", type: "int64" },
  { name: "distinct_id", type: "string" },
  { name: "person_key", type: "string" },
  { name: "received_after", type: "timestamp" },
  { name: "received_through", type: "timestamp" },
  { name: "cutoff_received_at", type: "timestamp" },
  { name: "checksum", type: "int64" },
];

type Fields = readonly { readonly name: string; readonly type: string }[];
type Tables = Engine["tables"];

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

const instant = (column: string) =>
  `CAST(replace(${column}, 'Z', '') AS TIMESTAMP)`;

const definitions = (fields: Fields) =>
  fields.map(({ name, type }) => `${name} ${TYPES[type] ?? ""}`).join(", ");

const selected = (fields: Fields, rows: readonly object[]) => {
  const shape = Object.fromEntries(
    fields.map(({ name, type }) => [
      name,
      type === "timestamp" ? "VARCHAR" : (TYPES[type] ?? ""),
    ]),
  );
  const values = fields.map(({ name, type }) =>
    type === "timestamp" ? instant(`r.${name}`) : `r.${name}`,
  );
  return {
    values: values.join(", "),
    source: `(SELECT unnest(from_json(${literal(JSON.stringify(rows))}, ${literal(JSON.stringify([shape]))})) AS r)`,
  };
};

export const createTables = ({ events, identityBuilds }: Tables) => [
  `CREATE TABLE ${events} (__ingest_ts TIMESTAMP, ${definitions(STREAM_FIELDS)})`,
  `CREATE TABLE ${identityBuilds} (${definitions(BUILD_FIELDS)})`,
];

export const insertRows = (
  { events, identityBuilds }: Tables,
  records: readonly StreamRecord[],
  builds: readonly IdentityBuildRow[],
) => {
  const event = selected(STREAM_FIELDS, records);
  const build = selected(BUILD_FIELDS, builds);
  return [
    ...(records.length === 0
      ? []
      : [
          `INSERT INTO ${events} SELECT ${instant("r.received_at")}, ${event.values} FROM ${event.source}`,
        ]),
    ...(builds.length === 0
      ? []
      : [
          `INSERT INTO ${identityBuilds} SELECT ${build.values} FROM ${build.source}`,
        ]),
  ];
};
