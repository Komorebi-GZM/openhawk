import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { Effect, Layer, Option, Schema } from "effect";
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http";

import type { LakeResources } from "../../cloud/lake/lake.ts";
import { LAKE_EVENTS, LAKE_NAMESPACE } from "../../cloud/lake/lake.ts";
import { basinEventQuery } from "../../stacks/cloudflare/event-query.ts";
import { EventQuery } from "../storage/event-query.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { basinLiterals } from "./basin-literals.ts";
import { registerDataFusion } from "./datafusion-sqlite.ts";
import type { VisibleRow } from "./identity-build.ts";
import {
  IDENTITY_ATTACH,
  IDENTITY_STATE_DDL,
  INGEST_TS_TRIGGER,
  PROCESS_PERSON_TRIGGER,
  BASIN_OVER_BUDGET,
  BASIN_REFUSED,
  insertBuildRows,
  openhawkFail,
  standInSql,
  utc6,
  visibleBuildRows,
} from "./identity-build.ts";
import { registerJson } from "./json-sqlite.ts";
import { sentRows } from "./projected-stream.ts";
import { refuseSharedNames, SharedName } from "./shared-names.ts";

const lake: LakeResources = {
  bucket: { get: async () => null, head: async () => null },
  catalog: {
    accountId: "test",
    bucket: "test",
    warehouse: "test",
    catalogUri: "https://fixture.invalid/catalog",
    sqlUrl: "https://fixture.invalid/sql",
  },
  token: "fixture",
};

const timestampSql = standInSql;

type SqlValue = string | number | bigint | Uint8Array | null;

export const jsonAsText = (json: SqlValue, ...path: SqlValue[]): SqlValue => {
  let value: unknown = typeof json === "string" ? JSON.parse(json) : null;
  for (const key of path) {
    value =
      value !== null && typeof value === "object" && typeof key === "string"
        ? Reflect.get(value, key)
        : undefined;
  }
  if (value === undefined || value === null) {
    return null;
  }
  return typeof value === "string" ? value : JSON.stringify(value);
};

const pick = (values: readonly SqlValue[], sign: 1 | -1): SqlValue => {
  let best: SqlValue = null;
  for (const value of values) {
    if (
      value !== null &&
      (best === null || (value > best ? sign : -sign) > 0)
    ) {
      best = value;
    }
  }
  return Number.isSafeInteger(best) ? BigInt(Number(best)) : best;
};

const seenValues = (seen: unknown): readonly unknown[] => {
  const parsed: unknown = JSON.parse(typeof seen === "string" ? seen : "[]");
  return Array.isArray(parsed) ? parsed : [];
};

const execute = (
  query: string,
  rows: readonly StreamRecord[],
  builds: readonly VisibleRow[],
) => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("md5", (value) =>
      createHash("md5").update(String(value)).digest("hex"),
    );
    db.function("utc6", utc6);
    db.function("encode", (value, format) => {
      if (format !== "hex") {
        throw new Error(`encode format ${String(format)}`);
      }
      return value === null
        ? null
        : Buffer.from(String(value), "utf8").toString("hex");
    });
    db.function("json_as_text", { varargs: true }, jsonAsText);
    db.function("least", { varargs: true }, (...values) => pick(values, -1));
    db.function("greatest", { varargs: true }, (...values) => pick(values, 1));
    db.function("openhawk_fail", openhawkFail);
    registerJson(db);
    registerDataFusion(db);
    db.aggregate("approx_distinct", {
      start: "[]",
      step: (seen, value) => {
        const set = new Set<unknown>(seenValues(seen));
        if (value !== null) {
          set.add(value);
        }
        return JSON.stringify([...set]);
      },
      result: (seen) => seenValues(seen).length,
    });
    db.exec(`ATTACH DATABASE ':memory:' AS ${LAKE_NAMESPACE};
 ${IDENTITY_ATTACH()}
 CREATE TABLE ${LAKE_EVENTS}(project_id INTEGER,uuid,event,distinct_id,properties,timestamp,received_at,session_id,fingerprint,kind,request_index,__ingest_ts,process_person);
 ${INGEST_TS_TRIGGER}
 ${PROCESS_PERSON_TRIGGER}
 ${IDENTITY_STATE_DDL}`);
    insertBuildRows(db, builds);
    const insert = db.prepare(
      `INSERT INTO ${LAKE_EVENTS} (project_id, uuid, event, distinct_id, properties, timestamp, received_at, session_id, fingerprint, kind, request_index) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const row of rows) {
      insert.run(
        row.project_id,
        row.uuid,
        row.event,
        row.distinct_id,
        row.properties,
        row.timestamp,
        row.received_at,
        row.session_id,
        row.fingerprint ?? null,
        row.kind,
        row.request_index,
      );
    }
    const statement = db.prepare(timestampSql(query));
    const result = statement.all();
    return {
      rows: result,
      schema: statement.columns().map(({ name }) => ({ name })),
    };
  } finally {
    db.close();
  }
};

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ warehouse: Schema.String, query: Schema.String }),
  ),
);

export const basinErrors: number[] = [];

export const issueArchive = (
  rows: readonly StreamRecord[],
  transform?: (query: string) => string,
  builds: readonly VisibleRow[] = visibleBuildRows,
) => ({
  lake,
  client: HttpClient.make((request, url) =>
    Effect.sync(() => {
      if (
        request.method !== "POST" ||
        url.href !== lake.catalog.sqlUrl ||
        !(request.body instanceof HttpBody.Uint8Array)
      ) {
        throw new Error("Unexpected archive request");
      }
      const input = decode(new TextDecoder().decode(request.body.body));
      if (input.warehouse !== lake.catalog.warehouse) {
        throw new Error("Wrong warehouse");
      }
      let result: ReturnType<typeof execute>;
      try {
        refuseSharedNames(input.query);
        const query = basinLiterals(input.query);
        result = execute(transform?.(query) ?? query, rows, builds);
      } catch (error) {
        const overBudget =
          error instanceof Error &&
          error.message.startsWith(`${BASIN_OVER_BUDGET}: `);
        const refused =
          !overBudget &&
          error instanceof Error &&
          error.message.startsWith(BASIN_REFUSED);
        if (
          !(error instanceof Error) ||
          (!refused &&
            !overBudget &&
            !(error instanceof SharedName) &&
            !error.message.includes("openhawk identity build not visible"))
        ) {
          throw error;
        }
        let code = 40_004;
        if (overBudget) {
          code = 40_015;
        } else if (refused) {
          code = 40_003;
        }
        basinErrors.push(code);
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            {
              success: false,
              errors: [
                {
                  code,
                  message: overBudget
                    ? error.message.slice(BASIN_OVER_BUDGET.length + 2)
                    : error.message,
                },
              ],
            },
            { status: overBudget ? 422 : 400 },
          ),
        );
      }
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ success: true, result }),
      );
    }),
  ),
});

export const archiveQuery = ({
  lake: resources,
  client,
}: ReturnType<typeof issueArchive>) =>
  basinEventQuery(
    Option.some(resources),
    Layer.succeed(HttpClient.HttpClient, client),
  );

export const withIssueArchive = <Value, Failure, Requirements>(
  call: Effect.Effect<Value, Failure, Requirements>,
  transform?: (query: string) => string,
) =>
  Effect.provideService(
    call,
    EventQuery,
    archiveQuery(issueArchive(sentRows, transform)),
  );
