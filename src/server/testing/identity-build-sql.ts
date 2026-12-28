import { DatabaseSync } from "node:sqlite";

import { LAKE_EVENTS, LAKE_NAMESPACE } from "../../cloud/lake/lake.ts";
import { r2SqlRejection } from "../../cloud/lake/reads/r2-sql-rules.ts";
import {
  IDENTITY_BUILD_RELATION,
  IDENTITY_NAMESPACE,
  PROOF_FAILURE,
} from "../storage/identity-build.ts";
import { r2SqlScanBudget } from "./basin-scan-budget.ts";
import { registerJson } from "./json-sqlite.ts";

export const IDENTITY_ATTACH = (file = ":memory:") =>
  `ATTACH DATABASE '${file}' AS ${IDENTITY_NAMESPACE};`;
export const IDENTITY_STATE_DDL = `CREATE TABLE ${IDENTITY_BUILD_RELATION}(project_id INTEGER, build_id TEXT, batch INTEGER, distinct_id TEXT, person_key TEXT, received_after TEXT, received_through TEXT, cutoff_received_at TEXT, checksum INTEGER)`;

export const INGEST_TS_TRIGGER = `CREATE TRIGGER IF NOT EXISTS ${LAKE_NAMESPACE}.openhawk_ingest_ts AFTER INSERT ON events_v1
   WHEN NEW.__ingest_ts IS NULL BEGIN
   UPDATE events_v1 SET __ingest_ts = utc6(NEW.received_at) WHERE rowid = NEW.rowid; END;`;
export const PROCESS_PERSON_TRIGGER = `CREATE TRIGGER IF NOT EXISTS ${LAKE_NAMESPACE}.openhawk_process_person AFTER INSERT ON events_v1
   WHEN NEW.process_person IS NULL BEGIN
   UPDATE events_v1 SET process_person = CASE WHEN json_valid(NEW.properties) THEN CASE json_type(NEW.properties, '$."$process_person_profile"') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END END WHERE rowid = NEW.rowid; END;`;

const castOrLiteral =
  /'(?:(?:'')|[^'])*'|CAST\((?<operand>timestamp|received_at|received_after|received_through|cutoff_received_at|'[0-9T:.Z+-]+') AS TIMESTAMP\)/giu;
export const BASIN_REFUSED = "Basin refused the statement";
export const BASIN_OVER_BUDGET =
  "Basin refused the statement over its scan budget";
const refuseUnsupported = (sql: string) => {
  const rejection = r2SqlRejection(sql);
  if (rejection !== undefined) {
    throw new Error(`${BASIN_REFUSED}: ${rejection}`);
  }
  const overBudget = r2SqlScanBudget(sql);
  if (overBudget !== undefined) {
    throw new Error(`${BASIN_OVER_BUDGET}: ${overBudget}`);
  }
  return sql;
};

const GS_TAIL = / AS (?<name>\w+)_src GROUP BY GROUPING SETS \(\(/u;
const groupingSetsForSqlite = (sql: string): string => {
  const found = GS_TAIL.exec(sql);
  if (found === null) {
    return sql;
  }
  const at = found.index;
  const name = found.groups?.["name"] ?? "";
  const tail = found[0];
  const grouping = `GROUPING(${name}_id) = 1`;
  let depth = 0;
  let open = at - 1;
  for (; open >= 0; open -= 1) {
    if (sql[open] === ")") {
      depth += 1;
    } else if (sql[open] === "(") {
      depth -= 1;
    }
    if (depth === 0) {
      break;
    }
  }
  const fromAt = sql.lastIndexOf("FROM", open);
  const selectAt = sql.lastIndexOf("SELECT ", fromAt);
  const select = sql.slice(selectAt + "SELECT ".length, fromAt);
  const source = sql.slice(open, at);
  const keysEnd = sql.indexOf("), ())", at);
  const keys = sql.slice(at + tail.length, keysEnd);
  const names = keys.split(",").map((key) => key.trim());
  let totalSelect = select.replaceAll(grouping, "1 = 1");
  for (const key of names) {
    totalSelect = totalSelect.replaceAll(
      new RegExp(`(?<!AS )\\b${key}\\b`, "gu"),
      "NULL",
    );
  }
  const rewritten = `SELECT ${select.replaceAll(grouping, "1 = 0")}FROM ${source} AS ${name}_src GROUP BY ${keys}
        UNION ALL SELECT ${totalSelect}FROM ${source} AS ${name}_src`;
  return groupingSetsForSqlite(
    sql.slice(0, selectAt) + rewritten + sql.slice(keysEnd + "), ())".length),
  );
};

const NANOSECOND_FIRST_MICROS = -9_223_372_036_854_775n;
const NANOSECOND_LAST_MICROS = 9_223_372_036_854_775n;
const microsOf = (text: string) =>
  BigInt(Date.parse(text)) * 1000n +
  BigInt(
    /\.\d{3}(?<micros>\d{1,3})/u
      .exec(text)
      ?.groups?.["micros"]?.padEnd(3, "0") ?? "0",
  );
const nanosecondTimestamp = (operand: string) => {
  const at = operand.startsWith("'") ? microsOf(operand.slice(1, -1)) : 0n;
  if (at < NANOSECOND_FIRST_MICROS || at > NANOSECOND_LAST_MICROS) {
    throw new Error(
      `${BASIN_REFUSED}: Cannot cast ${operand} to Timestamp(ns): converted value exceeds the representable i64 range`,
    );
  }
  return `utc6(${operand})`;
};

export const proofFailure = (sql: string) =>
  sql.replaceAll(PROOF_FAILURE, "openhawk_fail(base_rows)");

export const standInSql = (sql: string) =>
  proofFailure(groupingSetsForSqlite(refuseUnsupported(sql)))
    .replaceAll("CAST(timestamp AS DATE)", "substr(utc6(timestamp), 1, 10)")
    .replaceAll(castOrLiteral, (whole: string, operand: string | undefined) =>
      operand === undefined ? whole : nanosecondTimestamp(operand),
    );

export const standInCast = { raises: true };
export const openhawkFail = (rows: unknown): null => {
  if (standInCast.raises) {
    throw new Error(`openhawk identity build not visible ${String(rows)}`);
  }
  return null;
};

export const utc6 = (value: unknown) => {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error("Expected timestamp");
  }
  const iso = new Date(value).toISOString();
  const micros = (
    /\.(?<fraction>\d+)/u.exec(value)?.groups?.["fraction"] ?? ""
  ).padEnd(6, "0");
  return `${iso.slice(0, 19)}.${micros.slice(0, 6)}Z`;
};

export const standInLake = (path = ":memory:") => {
  const db = new DatabaseSync(path);
  db.function("utc6", { deterministic: true }, utc6);
  db.function("openhawk_fail", openhawkFail);
  registerJson(db);
  db.exec(`ATTACH DATABASE '${path === ":memory:" ? ":memory:" : `${path}.ns`}' AS ${LAKE_NAMESPACE};
 ${IDENTITY_ATTACH(path === ":memory:" ? ":memory:" : `${path}.identity`)}
 CREATE TABLE IF NOT EXISTS ${LAKE_EVENTS}(project_id INTEGER,uuid,event,distinct_id,properties,timestamp,received_at,session_id,fingerprint,kind,request_index,__ingest_ts,process_person);
 ${INGEST_TS_TRIGGER}
 ${PROCESS_PERSON_TRIGGER}
 ${IDENTITY_STATE_DDL.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS")}`);
  return {
    db,
    query: (sql: string) => db.prepare(standInSql(sql)).all(),
    close: () => {
      db.close();
    },
  };
};
