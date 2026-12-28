import type { Scope } from "effect";
import { Effect } from "effect";

import type { CompileEnv } from "../hawkql/compile/index.ts";
import { compiled as compile } from "../hawkql/compile/testing.ts";
import { lakeProblem } from "../hawkql/execute.ts";
import { packedRows } from "../hawkql/read-packed.ts";
import type { Cell } from "../hawkql/unpack.ts";
import { scopedIn } from "../storage/basin-scope.ts";
import type { OpenedEvents } from "../storage/event-query.contract.ts";
import type { PersonKeyEntry } from "../storage/person-identity.ts";

const FENCE = {
  floor: "2016-01-01T00:00:00.000000Z",
  expired: null,
  days: 3650,
  distinct_id: null,
  cutoff: null,
  incarnation: "1",
};

export interface EngineRun {
  readonly env?: Partial<CompileEnv>;
  readonly personKeys?: readonly PersonKeyEntry[];
}

type Compiled = ReturnType<typeof compile>;
type Base = Compiled["columns"][number]["ty"]["base"];

interface EngineUnderTest {
  readonly open: Effect.Effect<OpenedEvents, never, Scope.Scope>;
  readonly cell?: (value: unknown, base: Base) => unknown;
}

const withoutEarly = ({ early: _early, perReference, ...rest }: Compiled) => ({
  ...rest,
  ...(perReference === undefined
    ? {}
    : { perReference: { sql: perReference.sql, scopes: perReference.scopes } }),
});

const rowSet = (
  { columns }: Compiled,
  rows: readonly Readonly<Record<string, unknown>>[],
) =>
  JSON.stringify(
    rows
      .map((row) =>
        JSON.stringify(
          [...columns.map(({ internal }) => internal), "_p0", "_p1"].map(
            (name) => row[name],
          ),
        ),
      )
      .toSorted(),
  );

const cellOf = (value: unknown): Cell => {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return JSON.stringify(value.map((item) => cellOf(item)));
  }
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  throw new Error(`The engine returned a ${typeof value}`);
};

export const runOnEngine =
  ({ open, cell = (value) => value }: EngineUnderTest) =>
  (text: string, options: EngineRun = {}) =>
    Effect.gen(function* () {
      const { query, project } = yield* open;
      const { engine } = query;
      const result = compile(text, {
        ...options.env,
        engine,
        projectId: project,
      });
      const problem = lakeProblem(result, engine);
      if (problem !== undefined) {
        return yield* Effect.die(new Error(`SQL check: ${problem}`));
      }
      const read = (form: Compiled) =>
        Effect.gen(function* () {
          const scoped = scopedIn({ ...engine, readsEarly: true })(
            "openhawk_scoped_events",
          )(project, [FENCE], form.sql, {
            personKeys: options.personKeys ?? [],
            range: form.range,
            perReference: form.perReference,
            early: form.early,
          });
          if (new TextEncoder().encode(scoped).length > engine.maxScopedBytes) {
            return yield* Effect.die(
              new Error("scoped SQL over the engine's limit"),
            );
          }
          return yield* query.run(scoped);
        });
      const data = yield* read(result);
      if (result.early !== undefined) {
        const late = yield* read(withoutEarly(result));
        if (rowSet(result, data.rows) !== rowSet(result, late.rows)) {
          return yield* Effect.die(
            new Error(`Reading properties early changed the rows of: ${text}`),
          );
        }
      }
      if (result.pack !== undefined) {
        const packed = yield* packedRows(project, result.pack, data.rows);
        return { compiled: result, rows: packed.results };
      }
      return {
        compiled: result,
        rows: data.rows.map((row) =>
          result.columns.map(({ internal, ty }) => {
            if (!(internal in row)) {
              throw new Error(`The engine returned no column ${internal}`);
            }
            return cellOf(cell(row[internal], ty.base));
          }),
        ),
      };
    }).pipe(Effect.scoped);
