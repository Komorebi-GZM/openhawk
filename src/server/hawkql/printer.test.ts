import { beforeAll, describe, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import type { Expr, ScopedRelation, Select, SelectQuery } from "./ast.ts";
import { SCOPE } from "./ast.ts";
import { R2_SQL } from "./engines/r2-sql.ts";
import { HawkQLError, HawkQLInternalError } from "./errors.ts";
import {
  constantLiteral,
  floatLiteral,
  identifier,
  integerLiteral,
  stringLiteral,
} from "./literal.ts";
import {
  printExpr as printExprIn,
  printQuery as printQueryIn,
} from "./printer.ts";
import { evaluateLiteral as evaluate } from "./testing/evaluate-literal.ts";

beforeAll(() => loadParser());

const printQuery = (query: SelectQuery) => printQueryIn(query, R2_SQL);
const printExpr = (expr: Expr) => printExprIn(expr, R2_SQL);

const scoped7 = (sql: string): string =>
  `WITH openhawk_scoped_events AS (SELECT * FROM events WHERE project_id = 7) ${sql}`;

const scoped = (projectId = 7): ScopedRelation => ({
  kind: "scoped",
  projectId,
  alias: "e0",
  scope: SCOPE,
});

const col = (name: string, relation = "e0"): Expr => ({
  kind: "columnRef",
  relation,
  name,
});
const int = (value: bigint): Expr => ({ kind: "constant", value });
const str = (value: string): Expr => ({ kind: "constant", value });

const base: Select = {
  kind: "select",
  ctes: [],
  distinct: false,
  columns: [
    col("event"),
    {
      kind: "alias",
      expr: {
        kind: "call",
        name: "count",
        args: [{ kind: "star" }],
        distinct: false,
      },
      alias: "c0",
    },
  ],
  from: scoped(),
  where: {
    kind: "logical",
    op: "and",
    exprs: [
      {
        kind: "binary",
        op: "=",
        left: col("event"),
        right: str("$page'view"),
      },
      {
        kind: "binary",
        op: ">",
        left: col("timestamp"),
        right: {
          kind: "binary",
          op: "-",
          left: { kind: "call", name: "now", args: [], distinct: false },
          right: { kind: "interval", value: int(1n), unit: "week" },
        },
      },
    ],
  },
  groupBy: { kind: "exprs", exprs: [col("event")] },
  orderBy: [{ expr: { kind: "columnRef", name: "c0" }, direction: "desc" }],
  limit: { count: int(101n) },
};

const { limit: _unusedLimit, ...unlimited } = base;

const internalFailure = (run: () => unknown): HawkQLInternalError => {
  try {
    run();
  } catch (error) {
    if (error instanceof HawkQLInternalError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected an internal failure");
};

const badRequest = (run: () => unknown): HawkQLError => {
  try {
    run();
  } catch (error) {
    if (error instanceof HawkQLError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a 400");
};

describe("printQuery", () => {
  it("prints a lowered query that the lake checker accepts", () => {
    const sql = printQuery(base);
    expect(sql).toBe(
      `SELECT "e0"."event", count(*) AS "c0" FROM "openhawk_scoped_events" AS "e0" WHERE (("e0"."event" = '$page''view') AND ("e0"."timestamp" > (now() - INTERVAL '7 days'))) GROUP BY "e0"."event" ORDER BY "c0" DESC LIMIT 101`,
    );
    expect(checkLakeQuery(scoped7(sql))).toBeUndefined();
  });

  it("prints aggregate ORDER BY and GROUPING SETS the lake checker accepts", () => {
    const query: Select = {
      ...base,
      columns: [
        {
          kind: "alias",
          expr: {
            kind: "call",
            name: "string_agg",
            args: [col("event"), str(",")],
            distinct: false,
            orderBy: [{ expr: col("timestamp"), direction: "asc" }],
          },
          alias: "packed",
        },
      ],
      groupBy: { kind: "groupingSets", sets: [[col("event")], []] },
      orderBy: [],
    };
    const sql = printQuery(query);
    expect(sql).toContain(
      `string_agg("e0"."event", ',' ORDER BY "e0"."timestamp" ASC) AS "packed"`,
    );
    expect(sql).toContain(`GROUP BY GROUPING SETS (("e0"."event"), ())`);
    expect(checkLakeQuery(scoped7(sql))).toBeUndefined();
  });

  it("puts LIMIT on the statement and keeps members' own", () => {
    const union: SelectQuery = {
      kind: "unionAll",
      ctes: [],
      selects: [base, { ...base, limit: { count: int(5n) } }],
      orderBy: [],
      limit: { count: int(10n) },
    };
    const sql = printQuery(union);
    expect(sql.match(/LIMIT/gu)).toHaveLength(3);
    const open = printQuery({ ...union, selects: [unlimited, unlimited] });
    expect(open.match(/LIMIT/gu)).toHaveLength(1);
    expect(checkLakeQuery(scoped7(open))).toBeUndefined();
    expect(checkLakeQuery(scoped7(sql))).toBeUndefined();
  });

  describe("fails closed", () => {
    it.each<[string, () => unknown]>([
      ["a SELECT without LIMIT", () => printQuery(unlimited)],
      [
        "a bare OFFSET",
        () => printQuery({ ...base, limit: { offset: int(1n) } }),
      ],
      [
        "a UNION ALL without LIMIT",
        () =>
          printQuery({
            kind: "unionAll",
            ctes: [],
            selects: [base, base],
            orderBy: [],
          }),
      ],
      [
        "an unscoped table",
        () =>
          printQuery({ ...base, from: { kind: "table", chain: ["events"] } }),
      ],
      [
        "a forged scope",
        () =>
          printQuery({
            ...base,
            from: Object.assign(scoped(), {
              scope: Symbol("hawkql.scope"),
            }),
          }),
      ],
      ["project 0", () => printQuery({ ...base, from: scoped(0) })],
      [
        "an unresolved field",
        () => printExpr({ kind: "field", chain: ["event"] }),
      ],
      [
        "a placeholder",
        () => printExpr({ kind: "placeholder", chain: ["filters"] }),
      ],
      ["a bare star", () => printExpr({ kind: "star" })],
      ["a user identifier", () => printExpr(col('x" OR 1=1 --'))],
      ["an upper-case identifier", () => printExpr(col("Event"))],
      [
        "an unknown function",
        () =>
          printExpr({
            kind: "call",
            name: "pg_sleep",
            args: [int(1n)],
            distinct: false,
          }),
      ],
      [
        "a parametric call",
        () =>
          printExpr({
            kind: "call",
            name: "count",
            params: [int(1n)],
            args: [],
            distinct: false,
          }),
      ],
      [
        "an unknown cast type",
        () =>
          printExpr({
            kind: "cast",
            expr: int(1n),
            type: "regclass",
            tryCast: false,
          }),
      ],
      [
        "a non-constant interval",
        () => printExpr({ kind: "interval", value: col("n"), unit: "day" }),
      ],
      [
        "LIMIT over the ceiling",
        () => printQuery({ ...base, limit: { count: int(1_000_001n) } }),
      ],
      [
        "a negative LIMIT",
        () => printQuery({ ...base, limit: { count: int(-1n) } }),
      ],
      [
        "a column as LIMIT",
        () => printQuery({ ...base, limit: { count: col("event") } }),
      ],
      [
        "a column as OFFSET",
        () =>
          printQuery({
            ...base,
            limit: { count: int(1n), offset: col("event") },
          }),
      ],
      [
        "an unlowered TRY_CAST",
        () =>
          printExpr({
            kind: "cast",
            expr: int(1n),
            type: "BIGINT",
            tryCast: true,
          }),
      ],
      [
        "an unlowered QUALIFY",
        () => printQuery({ ...base, qualify: col("event") }),
      ],
      [
        "a one-operand AND",
        () => printExpr({ kind: "logical", op: "and", exprs: [col("event")] }),
      ],
      [
        "a derived table without an alias",
        () =>
          printQuery({
            ...base,
            from: { kind: "subqueryRelation", query: base },
          }),
      ],
    ])("%s", (_label, run) => {
      expect(internalFailure(run)).toBeInstanceOf(HawkQLInternalError);
    });
  });
});

describe("literals", () => {
  it("encodes values", () => {
    expect(stringLiteral("O'Reilly")).toBe("'O''Reilly'");
    expect(stringLiteral("")).toBe("''");
    expect(stringLiteral("emoji 🦅 ok")).toBe("'emoji 🦅 ok'");
    expect(stringLiteral("it's\\")).toBe("concat('it''s', chr(92))");
    expect(stringLiteral("a\nb\t")).toBe("concat('a', chr(10), 'b', chr(9))");
    expect(stringLiteral("\u007F")).toBe("chr(127)");
    expect(integerLiteral(-5n)).toBe("(-5)");
    expect(integerLiteral(2n ** 63n - 1n)).toBe("9223372036854775807");
    expect(floatLiteral(1)).toBe("1.0");
    expect(floatLiteral(-0.5)).toBe("(-0.5)");
    expect(constantLiteral(null)).toBe("NULL");
    expect(constantLiteral(true)).toBe("TRUE");
    expect(identifier("person_key")).toBe('"person_key"');
  });

  it.each([
    ["NUL", () => stringLiteral("a\u0000")],
    ["a C1 control", () => stringLiteral("a\u0085")],
    ["a lone surrogate", () => stringLiteral("a\uD800b")],
    ["an int over 64 bits", () => integerLiteral(2n ** 63n)],
    ["an int under 64 bits", () => integerLiteral(-(2n ** 63n) - 1n)],
    ["NaN", () => floatLiteral(Number.NaN)],
    ["Infinity", () => floatLiteral(Number.POSITIVE_INFINITY)],
  ])("refuses %s with a 400", (_label, run) => {
    expect(badRequest(run).status).toBe(400);
  });

  it("round-trips 5,000 random strings or refuses them", () => {
    const pool = [
      "'",
      "''",
      '"',
      "\\",
      "`",
      "--",
      "/*",
      "*/",
      ";",
      "$",
      "#",
      "a",
      "Z",
      " ",
      "%",
      "_",
      "\u0000",
      "\n",
      " ",
      "é",
      "🦅",
      "{",
      "}",
      "?",
      ":",
      "\uD800",
      "\uDC00",
    ];
    let seed = 24_301;
    const random = (limit: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 1;
      return seed % limit;
    };
    let accepted = 0;
    for (let round = 0; round < 5000; round += 1) {
      const value = Array.from(
        { length: random(12) },
        () => pool[random(pool.length)] ?? "",
      ).join("");
      let literal: string;
      try {
        literal = stringLiteral(value);
      } catch (error) {
        expect(error).toBeInstanceOf(HawkQLError);
        expect(
          value.split("").some((char) => {
            const code = char.codePointAt(0) ?? 0;
            return code === 0 || (code >= 0x80 && code <= 0x9f);
          }) || !value.isWellFormed(),
        ).toBe(true);
        continue;
      }
      accepted += 1;
      expect(evaluate(literal)).toBe(value);
      expect(literal).not.toMatch(/[\\\p{Cc}]/u);
      expect(
        checkLakeQuery(`SELECT ${literal} AS v FROM events LIMIT 1`),
      ).toBeUndefined();
    }
    expect(accepted).toBeGreaterThan(1000);
  });
});
