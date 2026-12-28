import { balancedOr, sqlString } from "../../cloud/lake/lake-sql.ts";
import { DISTINCT_ID_KEY_SQL } from "../../persons/person-key.ts";
import type { ScopePlan } from "../storage/basin-scope.ts";
import {
  JOINED_PERSON_KEY,
  PROOF_FAILURE,
  PROOF_ID,
} from "../storage/identity-build-rows.ts";
import type { ArmPin, DualPlan } from "../storage/identity-dual.ts";
import { checkArm } from "../storage/identity-dual.ts";
import type { PersonKeyEntry } from "../storage/person-identity.ts";
import { PERSONLESS_DROPPED_EVENTS } from "../storage/personless-drop.ts";
import { earlyValue } from "./early-read.ts";
import type { Engine } from "./printer.ts";
import { compareBytes } from "./unpack.ts";

export const instant = (iso: string) => {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/u.test(iso)) {
    throw new Error("Invalid cutoff");
  }
  return `CAST(${sqlString(iso)} AS TIMESTAMP)`;
};

const CASE_LEAF = 64;

const keyArm = (entry: PersonKeyEntry): string =>
  entry.retired.length === 0
    ? sqlString(entry.key)
    : `CASE ${entry.retired
        .map(
          (interval) =>
            `WHEN received_at <= ${instant(interval.through)} THEN ${sqlString(interval.key)}`,
        )
        .join(" ")} ELSE ${sqlString(entry.key)} END`;

const keyTree = (
  entries: readonly PersonKeyEntry[],
  fallback: string,
): string => {
  if (entries.length <= CASE_LEAF) {
    return `CASE distinct_id ${entries
      .map(
        (entry) => `WHEN ${sqlString(entry.distinctId)} THEN ${keyArm(entry)}`,
      )
      .join(" ")} ELSE ${fallback} END`;
  }
  const middle = Math.ceil(entries.length / 2);
  const pivot = entries[middle]?.distinctId ?? "";
  return `CASE WHEN distinct_id < ${sqlString(pivot)} THEN ${keyTree(entries.slice(0, middle), fallback)} ELSE ${keyTree(entries.slice(middle), fallback)} END`;
};

export const personKeySql = (
  entries: readonly PersonKeyEntry[],
  fallback = DISTINCT_ID_KEY_SQL,
): string =>
  entries.length === 0
    ? fallback
    : keyTree(
        entries.toSorted((left, right) =>
          compareBytes(left.distinctId, right.distinctId),
        ),
        fallback,
      );

const instantOf = (ms: number): string =>
  `${new Date(ms).toISOString().slice(0, 23)}000Z`;

const PERSON_ONLY = [...PERSONLESS_DROPPED_EVENTS]
  .map((name) => sqlString(name))
  .join(", ");

export const keptSource = (engine: Engine, columns: string, where: string) =>
  `(
      SELECT ${columns} FROM ${engine.tables.events} WHERE ${where}
        AND (event NOT IN (${PERSON_ONLY}) OR coalesce(process_person, true))
      ) AS receipts`;

const PROCESS_PERSON = /\bprocess_person\b/u;

const columnsWith = (properties: string, flag: string) =>
  `project_id, uuid, event, distinct_id, ${properties}, timestamp, received_at, session_id, request_index, fingerprint${flag}`;

const rankedReceipts = (
  engine: Engine,
  where: string,
  {
    read,
    kept,
    flag,
  }: { readonly read: string; readonly kept: string; readonly flag: string },
) =>
  `SELECT project_id, uuid, event, distinct_id, ${kept},
        CAST(timestamp AS TIMESTAMP) AS timestamp,
        CAST(received_at AS TIMESTAMP) AS received_at, session_id, request_index, fingerprint${flag},
        row_number() OVER (PARTITION BY project_id, uuid, event, CAST(timestamp AS DATE)
          ORDER BY CAST(received_at AS TIMESTAMP), request_index, distinct_id, timestamp, __ingest_ts, session_id, fingerprint) AS receipt_rank
      FROM ${keptSource(engine, `${columnsWith(read, flag)}, __ingest_ts`, where)}`;

const batchesOf = (pin: ArmPin) =>
  pin.from === undefined
    ? `= ${pin.through}`
    : `BETWEEN ${pin.from} AND ${pin.through}`;

const arm = (
  engine: Engine,
  plan: DualPlan,
  name: string,
  pin: ArmPin,
  latest?: "rank",
) => {
  checkArm(pin);
  const col = (column: string) => `${name}_${column}`;
  const extra =
    latest === "rank"
      ? `, rank() OVER (PARTITION BY distinct_id ORDER BY batch DESC) AS ${col("rank")}`
      : "";
  const literalExtra = latest === undefined ? "" : ", CAST(NULL AS BIGINT)";
  const keys = `${col("id")}, ${col("key")}, ${col("after")}, ${col("through")}, ${col("cutoff")}${latest === undefined ? "" : `, ${col("rank")}`}`;
  const total = `GROUPING(${col("id")}) = 1`;
  const grouped = `SELECT CASE WHEN ${total} THEN ${sqlString(PROOF_ID)} ELSE ${col("id")} END AS ${col("id")}, ${col("key")}, ${col("after")}, ${col("through")}, ${col("cutoff")}${latest === undefined ? "" : `, ${col("rank")}`},
        CASE WHEN ${total} THEN count(*) END AS ${col("rows")},
        CASE WHEN ${total} THEN sum(${col("checksum")}) END AS ${col("sum")},
        CASE WHEN ${total} THEN sum(${col("sentinel")}) END AS ${col("sentinels")}
      FROM (
        SELECT distinct_id AS ${col("id")}, person_key AS ${col("key")}, CAST(received_after AS TIMESTAMP) AS ${col("after")}, CAST(received_through AS TIMESTAMP) AS ${col("through")}, CAST(cutoff_received_at AS TIMESTAMP) AS ${col("cutoff")}, checksum AS ${col("checksum")}, CASE WHEN distinct_id IS NULL THEN 1 ELSE 0 END AS ${col("sentinel")}${extra}
        FROM ${engine.tables.identityBuilds} WHERE project_id = ${plan.projectId} AND build_id = ${sqlString(plan.buildId)} AND batch ${batchesOf(pin)}
        UNION ALL
        SELECT CAST(NULL AS VARCHAR), CAST(NULL AS VARCHAR), CAST(NULL AS TIMESTAMP), CAST(NULL AS TIMESTAMP), CAST(NULL AS TIMESTAMP), CAST(0 AS BIGINT), CAST(0 AS BIGINT)${literalExtra}
      ) AS ${name}_src GROUP BY GROUPING SETS ((${keys}), ())`;
  return `openhawk_identity_${name} AS (
    ${
      latest === "rank"
        ? `SELECT * FROM (
      ${grouped}
    ) AS ${name}_grouped WHERE ${col("rows")} IS NOT NULL OR ${col("rank")} = 1`
        : grouped
    }
  )`;
};

const join = (name: string) =>
  `LEFT JOIN openhawk_identity_${name} ON ${name}_id = distinct_id AND (${name}_after IS NULL OR received_at > ${name}_after) AND (${name}_through IS NULL OR received_at <= ${name}_through)`;

const identityMatch = (plan: DualPlan) => {
  const resolve = (column: string) =>
    plan.delta === undefined
      ? `base_${column}`
      : `CASE WHEN delta_id IS NOT NULL THEN delta_${column} ELSE base_${column} END`;
  return {
    joins: `${plan.delta === undefined ? "" : `${join("delta")} `}${join("base")}`,
    key: resolve("key"),
    cutoff: resolve("cutoff"),
  };
};

const proven = (name: string, pin: ArmPin) =>
  `${name}_rows = ${pin.rows + 1} AND ${name}_sum = ${pin.checksum} AND ${name}_sentinels = ${pin.sentinels}`;

const total = (name: string) =>
  `(SELECT max(${name}_rows) AS ${name}_rows, max(${name}_sum) AS ${name}_sum, max(${name}_sentinels) AS ${name}_sentinels FROM openhawk_identity_${name}) AS ${name}_total`;

const dualEvents = (
  engine: Engine,
  plan: DualPlan,
  parts: {
    columns: string;
    personKey: string;
    ranked: string;
    visible: string;
  },
) => {
  const arms = [
    { name: "base", pin: plan.base },
    ...(plan.delta === undefined ? [] : [{ name: "delta", pin: plan.delta }]),
  ];
  const ok = arms.map(({ name, pin }) => proven(name, pin)).join(" AND ");
  const { joins, key, cutoff } = identityMatch(plan);
  return {
    ctes: [
      ...(plan.delta === undefined
        ? []
        : [arm(engine, plan, "delta", plan.delta, "rank")]),
      arm(engine, plan, "base", plan.base),
      `openhawk_identity_proof AS (
    SELECT CAST(CASE WHEN ${ok} THEN '1' ELSE ${PROOF_FAILURE} END AS BIGINT) AS identity_proof
    FROM ${arms.map(({ name }) => total(name)).join(" CROSS JOIN ")}
  )`,
    ].join(",\n  "),
    events: `SELECT ${parts.columns}${parts.personKey} FROM (
      SELECT ranked.*, ${key} AS identity_key
      FROM (
          ${parts.ranked}
        ) AS ranked ${joins}
      WHERE ${parts.visible} AND ((${cutoff}) IS NULL OR received_at > (${cutoff}))
    ) AS joined WHERE (SELECT identity_proof FROM openhawk_identity_proof) = 1`,
  };
};

const oneOf = (ids: readonly string[]) => {
  const texts = ids.map((id) => sqlString(id));
  return texts.length === 1 ? `= ${texts.join("")}` : `IN (${texts.join(",")})`;
};

const excludeErased = (engine: Engine, ranked: string, plan: ScopePlan) => {
  const match =
    plan.identity === undefined || !plan.identityFences
      ? undefined
      : identityMatch(plan.identity);
  const terms = [...Map.groupBy(plan.erasures, ({ cutoff }) => cutoff)].map(
    ([cutoff, sharing]) =>
      `(distinct_id ${oneOf(
        sharing.map(({ distinctId }) => distinctId),
      )} AND received_at <= ${instant(cutoff)})`,
  );
  const erased =
    match === undefined
      ? terms
      : [...terms, `received_at <= (${match.cutoff})`];
  if (erased.length === 0) {
    return ranked;
  }
  return `SELECT candidates.* FROM (
        ${ranked}
      ) AS candidates
      LEFT JOIN (
        SELECT uuid AS erased_uuid, event AS erased_event, min(received_at) AS erased_at
        FROM (
          SELECT uuid, event, distinct_id, CAST(received_at AS TIMESTAMP) AS received_at
          FROM ${keptSource(
            engine,
            "uuid, event, distinct_id, received_at",
            `project_id = ${plan.projectId} AND kind = 'event'`,
          )}
        ) AS copies ${match?.joins ?? ""}
        WHERE ${balancedOr(erased)}
        GROUP BY uuid, event
      ) AS erased_keys ON candidates.uuid = erased_uuid AND candidates.event = erased_event
      WHERE erased_at IS NULL OR candidates.received_at < erased_at`;
};

const hiddenFirst = (columns: readonly string[], events: string) =>
  `SELECT ${columns
    .map(
      (column) =>
        `CASE WHEN abs(random()) >= 0 THEN ${column} ELSE ${column} END AS ${column}`,
    )
    .join(", ")} FROM (
    ${events}
    ) AS shown`;

const utf8 = new TextEncoder();

export const printScope = (
  engine: Engine,
  plan: ScopePlan,
  text: string,
): string | undefined => {
  const personKey =
    plan.personKeys === undefined
      ? ""
      : `, ${personKeySql(
          plan.personKeys,
          plan.identity === undefined ? undefined : JOINED_PERSON_KEY,
        )} AS person_key`;
  const values = plan.values ?? [];
  const kept =
    values.length === 0
      ? "properties"
      : values.map((_value, index) => earlyValue(index)).join(", ");
  const read =
    values.length === 0
      ? "properties"
      : values
          .map((value, index) => `${value} AS ${earlyValue(index)}`)
          .join(", ");
  const flag = PROCESS_PERSON.test(text) ? ", process_person" : "";
  const columns = columnsWith(kept, flag);
  const visibleSql = `receipt_rank = 1 AND timestamp >= ${instant(plan.floor)}`;
  const defined = new Map<string, string>();
  let arms = "";
  let bytes = utf8.encode(text).length;
  const bodies: string[] = [];
  for (const { name: cte, from, to, ingestFrom, events } of plan.scopes) {
    const named = events === undefined ? "" : ` AND event ${oneOf(events)}`;
    const key = `${from}/${to ?? ""}${named}`;
    const same = defined.get(key);
    let body = `${cte} AS (SELECT * FROM ${same ?? ""})`;
    if (same === undefined) {
      defined.set(key, cte);
      const bounds = `timestamp >= CAST(${sqlString(instantOf(from))} AS TIMESTAMP)${
        to === undefined
          ? ""
          : ` AND timestamp < CAST(${sqlString(instantOf(to))} AS TIMESTAMP)`
      }
        AND __ingest_ts >= CAST(${sqlString(instantOf(ingestFrom))} AS TIMESTAMP)`;
      const candidates = excludeErased(
        engine,
        rankedReceipts(
          engine,
          `project_id = ${plan.projectId} AND kind = 'event'${named}
        AND ${bounds}`,
          { read, kept, flag },
        ),
        plan,
      );
      let shown = `SELECT ${columns}${personKey} FROM (
      ${candidates}
    ) AS ranked WHERE ${visibleSql}`;
      if (plan.identity !== undefined) {
        const dual = dualEvents(engine, plan.identity, {
          columns,
          personKey,
          ranked: candidates,
          visible: visibleSql,
        });
        if (arms === "") {
          arms = dual.ctes;
          bytes += utf8.encode(arms).length;
        }
        shown = dual.events;
      }
      const names = [
        ...columns.split(", "),
        ...(personKey === "" ? [] : ["person_key"]),
      ];
      body = `${cte} AS (
    ${cte === "events" ? shown : hiddenFirst(names, shown)}
  )`;
    }
    bytes += utf8.encode(body).length;
    if (bytes > engine.maxScopedBytes) {
      return undefined;
    }
    bodies.push(body);
  }
  const relation = `WITH ${arms === "" ? "" : `${arms},\n  `}${bodies.join(",\n  ")}`;
  const scoped = `${relation}\n${text.replace(/^\s*with\b/iu, ", ")}`;
  return utf8.encode(scoped).length > engine.maxScopedBytes
    ? undefined
    : scoped;
};
