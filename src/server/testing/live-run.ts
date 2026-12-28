import { Effect } from "effect";

import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { compiled as compile } from "../hawkql/compile/testing.ts";
import { packedRows } from "../hawkql/read-packed.ts";
import type { Cell } from "../hawkql/unpack.ts";
import { scopedAs } from "../storage/basin-scope.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { LiveLake, liveLake } from "./live-lake.ts";
import type { StandInRun } from "./query-stand-in.ts";

const SCOPED_SQL_BYTES = 100_000;

const FENCE = {
  floor: "2016-01-01T00:00:00.000000Z",
  expired: null,
  days: 3650,
  distinct_id: null,
  cutoff: null,
  incarnation: "1",
};

const checked = (
  sql: string,
  perReference: ReturnType<typeof compile>["perReference"],
) =>
  checkLakeQuery(sql, "compiled") ??
  (perReference === undefined
    ? undefined
    : checkLakeQuery(
        perReference.sql,
        "compiled",
        perReference.scopes.map((scope) => scope.name),
      ));

const cellsOf = (
  columns: ReturnType<typeof compile>["columns"],
  rows: readonly Readonly<Record<string, unknown>>[],
): (readonly Cell[])[] =>
  rows.map((row) =>
    columns.map(({ internal }): Cell => {
      const value: unknown = row[internal];
      if (Array.isArray(value)) {
        return JSON.stringify(value);
      }
      return typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
        ? value
        : null;
    }),
  );

const runOnLake = (
  standIn: number,
  text: string,
  records: readonly StreamRecord[],
  options: StandInRun,
) =>
  Effect.gen(function* runLive() {
    const { query, projectFor } = yield* LiveLake;
    const result = compile(text, options.env);
    const problem = checked(result.sql, result.perReference);
    if (problem !== undefined) {
      return yield* Effect.die(new Error(`lake check: ${problem}`));
    }
    const project = yield* projectFor(standIn, records);
    const extra = options.transform ?? ((sql: string) => sql);
    const scoped = extra(
      scopedAs("openhawk_scoped_events")(project, [FENCE], result.sql, {
        personKeys: options.personKeys ?? [],
        range: result.range,
        perReference: result.perReference,
        early: result.early,
      }),
    );
    if (new TextEncoder().encode(scoped).length > SCOPED_SQL_BYTES) {
      return yield* Effect.die(new Error("scoped SQL over Basin's limit"));
    }
    const data = yield* query(scoped);
    if (result.pack !== undefined) {
      const packed = yield* packedRows(project, result.pack, data.rows);
      return {
        compiled: result,
        rows: packed.results,
        truncated: packed.truncated,
      };
    }
    return { compiled: result, rows: cellsOf(result.columns, data.rows) };
  });

export const runOnLiveLake =
  (standIn: number) =>
  (text: string, records: readonly StreamRecord[], options: StandInRun = {}) =>
    Effect.flatten(
      Effect.promise((signal) =>
        liveLake.runPromiseExit(runOnLake(standIn, text, records, options), {
          signal,
        }),
      ),
    );
