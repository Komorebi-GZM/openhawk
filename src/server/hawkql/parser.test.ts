import { describe, expect, it } from "@effect/vitest";

import type { Expr, Select, SelectQuery } from "./ast.ts";
import { HawkQLError } from "./errors.ts";
import { parse } from "./parser.ts";

const show = (expr: Expr): string => {
  switch (expr.kind) {
    case "constant": {
      return typeof expr.value === "string"
        ? `'${expr.value}'`
        : String(expr.value);
    }
    case "field": {
      return expr.chain.join(".");
    }
    case "placeholder": {
      return `{${expr.chain.join(".")}}`;
    }
    case "star": {
      return expr.table === undefined ? "*" : `${expr.table}.*`;
    }
    case "binary": {
      return `(${expr.op} ${show(expr.left)} ${show(expr.right)})`;
    }
    case "logical": {
      return `(${expr.op} ${expr.exprs.map((item) => show(item)).join(" ")})`;
    }
    case "not": {
      return `(not ${show(expr.expr)})`;
    }
    case "negate": {
      return `(neg ${show(expr.expr)})`;
    }
    case "isNull": {
      return `(${expr.negated ? "isNotNull" : "isNull"} ${show(expr.expr)})`;
    }
    case "between": {
      return `(${expr.negated ? "notBetween" : "between"} ${show(expr.expr)} ${show(expr.low)} ${show(expr.high)})`;
    }
    case "in": {
      const target = expr.list;
      const items =
        "kind" in target
          ? "select"
          : target.map((item) => show(item)).join(" ");
      return `(${expr.negated ? "notIn" : "in"} ${show(expr.expr)} [${items}])`;
    }
    case "case": {
      const whens = expr.whens
        .map(({ condition, result }) => `${show(condition)}=>${show(result)}`)
        .join(" ");
      const otherwise =
        expr.otherwise === undefined ? "" : ` else ${show(expr.otherwise)}`;
      return `(case ${whens}${otherwise})`;
    }
    case "cast": {
      return `(${expr.tryCast ? "tryCast" : "cast"} ${show(expr.expr)} ${expr.type})`;
    }
    case "interval": {
      return `(interval ${show(expr.value)} ${expr.unit})`;
    }
    case "index": {
      return `${show(expr.expr)}[${show(expr.index)}]`;
    }
    case "array":
    case "tuple": {
      return `${expr.kind}(${expr.items.map((item) => show(item)).join(" ")})`;
    }
    case "subquery": {
      return "(subquery)";
    }
    case "alias": {
      return `(as ${show(expr.expr)} ${expr.alias})`;
    }
    case "call": {
      const params =
        expr.params === undefined
          ? ""
          : `(${expr.params.map((item) => show(item)).join(" ")})`;
      const args = expr.args.map((item) => show(item)).join(" ");
      const over = expr.over === undefined ? "" : " over";
      return `${expr.name}${params}(${expr.distinct ? "distinct " : ""}${args})${over}`;
    }
    case "columnRef":
    case "hidden": {
      return `<${expr.kind}>`;
    }
    default: {
      return expr satisfies never;
    }
  }
};

const select = (query: SelectQuery): Select => {
  if (query.kind !== "select") {
    throw new Error(`expected a select, got ${query.kind}`);
  }
  return query;
};

const expr = (text: string): string => {
  const [column] = select(parse(`select ${text}`)).columns;
  if (column === undefined) {
    throw new Error("no column");
  }
  return show(column);
};

const failure = (text: string): HawkQLError => {
  try {
    parse(text);
  } catch (error) {
    if (error instanceof HawkQLError) {
      return error;
    }
    throw error;
  }
  throw new Error(`expected ${JSON.stringify(text)} to fail`);
};

describe("precedence (HogQLParser.g4)", () => {
  it.each([
    ["a AND b OR c", "(or (and a b) c)"],
    ["a OR b AND c", "(or a (and b c))"],
    ["a or b or c", "(or a b c)"],
    ["(a and b) and c", "(and a b c)"],
    ["NOT a = b", "(not (= a b))"],
    ["NOT a AND b", "(and (not a) b)"],
    ["NOT (a = b)", "(not (= a b))"],
    ["not(a = b) or c", "(or (not (= a b)) c)"],
    ["NOT (a) AND b", "(and (not a) b)"],
    ["not a or not b", "(or (not a) (not b))"],
    ["a BETWEEN 1 AND 2 AND b", "(and (between a 1 2) b)"],
    ["a NOT BETWEEN 1 + 1 AND 2 * 3", "(notBetween a (+ 1 1) (* 2 3))"],
    ["-a * b", "(* (neg a) b)"],
    ["a + b * c", "(+ a (* b c))"],
    ["a - b - c", "(- (- a b) c)"],
    ["a / b % c", "(% (/ a b) c)"],
    ["a || b = c", "(= (|| a b) c)"],
    ["a = b IS NULL", "(isNull (= a b))"],
    ["a IS NOT NULL AND b", "(and (isNotNull a) b)"],
    ["a < b = c", "(= (< a b) c)"],
    ["a == b", "(= a b)"],
    ["a <> b", "(!= a b)"],
    ["a ? b : c ? d : e", "(case a=>b else (case c=>d else e))"],
    ["a ?? b", "ifNull(a b)"],
    ["a IS DISTINCT FROM b", "(is distinct from a b)"],
    ["a <=> b", "(is not distinct from a b)"],
    ["x NOT IN (1, 2)", "(notIn x [1 2])"],
    ["x IN (1)", "(in x [1])"],
    ["x in (select 1)", "(in x [select])"],
    [
      "x NOT LIKE 'a%' AND y ILIKE 'b'",
      "(and (not like x 'a%') (ilike y 'b'))",
    ],
    ["1 - -1", "(- 1 -1)"],
    ["- 2 * 3", "(* -2 3)"],
    ["a.b[1]::String", "(cast a.b[1] String)"],
  ])("%s", (text, expected) => {
    expect(expr(text)).toBe(expected);
  });
});

describe("PostHog parser cases", () => {
  it.each([
    ["a between 1 and 2 and c", "(a between 1 and 2) and c"],
    ["a between 1 and 2 and 3 and 4", "(a between 1 and 2) and 3 and 4"],
    [
      "x = 1 and a between 1 and 2 and c = 3",
      "((x = 1) and (a between 1 and 2)) and (c = 3)",
    ],
    ["a between b and c or d", "(a between b and c) or d"],
    ["a not between 1 and 2 and c", "(a not between 1 and 2) and c"],
    [
      "timestamp between 'x' and 'y' and uuid in ('u1', 'u2')",
      "(timestamp between 'x' and 'y') and (uuid in ('u1', 'u2'))",
    ],
  ])("%s", (text, parenthesized) => {
    expect(expr(text)).toBe(expr(parenthesized));
  });

  it("binds BETWEEN tighter than prefix NOT and chains it to the left", () => {
    expect(expr("not a between 1 and 2")).toBe("(not (between a 1 2))");
    expect(expr("not a between 1 and 2 and c")).toBe(
      "(and (not (between a 1 2)) c)",
    );
    expect(expr("a between 1 and 2 between 3 and 4")).toBe(
      "(between (between a 1 2) 3 4)",
    );
  });
});

describe("expressions", () => {
  it.each([
    ["properties.$browser", "properties.$browser"],
    ["e.properties.`$screen width`", "e.properties.$screen width"],
    ["properties['$os']", "properties['$os']"],
    ["count(*)", "count(*)"],
    ["count()", "count()"],
    ["count(DISTINCT person_id)", "count(distinct person_id)"],
    ["quantile(0.5)(x)", "quantile(0.5)(x)"],
    ["countIf(event = '$pageview')", "countIf((= event '$pageview'))"],
    [
      "row_number() OVER (PARTITION BY a ORDER BY b DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)",
      "row_number() over",
    ],
    ["CASE WHEN a THEN 1 ELSE 2 END", "(case a=>1 else 2)"],
    ["CASE x WHEN 1 THEN 'a' END", "(case 1=>'a')"],
    ["CAST(x AS Int64)", "(cast x Int64)"],
    ["TRY_CAST(x AS Float64)", "(tryCast x Float64)"],
    ["INTERVAL 7 DAY", "(interval 7 day)"],
    ["INTERVAL '2 week'", "(interval 2 week)"],
    ["now() - INTERVAL 1 hour", "(- now() (interval 1 hour))"],
    ["[1, 2]", "array(1 2)"],
    ["(1, 'a')", "tuple(1 'a')"],
    ["(select 1)", "(subquery)"],
    ["{filters}", "{filters}"],
    ["{filters.dateRange.from}", "{filters.dateRange.from}"],
    ["true", "true"],
    ["NULL", "null"],
    ["1.5e3", "1500"],
    ["9223372036854775807", "9223372036854775807"],
    ["'it''s'", "'it's'"],
    [String.raw`'a\'b'`, "'a'b'"],
    ["x as total", "(as x total)"],
    ["x total", "(as x total)"],
    ['x AS "Total Count"', "(as x Total Count)"],
  ])("%s", (text, expected) => {
    expect(expr(text)).toBe(expected);
  });

  it("reads keywords as field names where HogQL does", () => {
    const { columns } = select(
      parse("select date, timestamp, event, id from events"),
    );
    expect(columns.map((column) => show(column))).toEqual([
      "date",
      "timestamp",
      "event",
      "id",
    ]);
  });
});

describe("statements", () => {
  it("parses clauses", () => {
    const query = select(
      parse(`
        select event, count() as c
        from events e
        left join persons p on p.id = e.person_id
        where timestamp > now() - interval 7 day
        group by event
        having c > 10
        order by c desc nulls last, event
        limit 10 offset 5`),
    );
    expect(query.from?.kind).toBe("join");
    expect(query.groupBy).toMatchObject({ kind: "exprs" });
    expect(query.orderBy).toMatchObject([
      { direction: "desc", nulls: "last" },
      { direction: "asc" },
    ]);
    expect(query.limit?.count).toMatchObject({ value: 10n });
    expect(query.limit?.offset).toMatchObject({ value: 5n });
  });

  it("parses CTEs and UNION ALL, with a trailing ORDER BY/LIMIT after ')' on the set", () => {
    const query = parse(
      "with a as (select 1 as x), b as (select 2 as x) (select x from a) union all (select x from b) limit 3",
    );
    expect(query.kind).toBe("unionAll");
    if (query.kind === "unionAll") {
      expect(query.selects).toHaveLength(2);
      expect(query.limit?.count).toMatchObject({ value: 3n });
      expect(query.selects[1]?.limit).toBeUndefined();
    }
  });

  it("parses GROUPING SETS, QUALIFY, joins and derived tables", () => {
    const query = select(
      parse(
        "select a, b from (select a, b from t) as s cross join u inner join v on v.k = s.a group by grouping sets ((a), (a, b), ()) qualify row_number() over (partition by a) = 1",
      ),
    );
    expect(query.groupBy).toMatchObject({ kind: "groupingSets" });
    expect(query.qualify?.kind).toBe("binary");
  });
});

describe("rejections (400 with a code)", () => {
  it.each([
    ["", "empty_query"],
    ["select 1; select 2", "forbidden_semicolon"],
    ["select 1;;", "forbidden_semicolon"],
    ["select 1; -- x\n2", "forbidden_semicolon"],
    ["select 1 /* x", "unclosed_comment"],
    ["select 1 /* a /* b */ c */", "syntax_error"],
    ["select $$x$$", "forbidden_dollar_quote"],
    ["select 'a\u0085b'", "unsupported_character"],
    ["select 'a\u0000b'", "unsupported_character"],
    [String.raw`select 'a\qb'`, "bad_escape"],
    [String.raw`select '\x4'`, "bad_escape"],
    [String.raw`select '\N'`, "bad_escape"],
    ["select `a\\`b`", "bad_escape"],
    [String.raw`select 'a\'`, "unclosed_quote"],
    ["select f'{a}'", "unsupported_syntax"],
    ["select 1 union select 2", "unsupported_syntax"],
    ["select 1 union distinct select 2", "unsupported_syntax"],
    ["select 1 except select 2", "unsupported_syntax"],
    ["select 1 intersect select 2", "unsupported_syntax"],
    ["select a from t array join a", "unsupported_syntax"],
    ["select a from t limit 1, 2", "unsupported_syntax"],
    ["select a from t limit 10 percent", "unsupported_syntax"],
    ["select a from t order by a limit 1 with ties", "unsupported_syntax"],
    ["select a from t limit 1, 2 by a", "unsupported_syntax"],
    ["select a from t limit 1 by a limit 2 by a", "unsupported_syntax"],
    ["(select a from t limit 1 by a) order by a limit 2", "unsupported_syntax"],
    ["select a from t settings max_threads = 1", "unsupported_syntax"],
    ["select a from t right join u on 1 = 1", "unsupported_syntax"],
    ["select a from t full join u on 1 = 1", "unsupported_syntax"],
    ["select a from t final", "unsupported_syntax"],
    ["select a from t sample 0.1", "unsupported_syntax"],
    ["select a from t join u using (k)", "unsupported_syntax"],
    ["select a from numbers(10)", "unsupported_syntax"],
    ["select arrayMap(x -> x, a)", "unsupported_syntax"],
    ["select {x + 1}", "unsupported_syntax"],
    ["select t.1", "unsupported_syntax"],
    ["select a in cohort 1", "unsupported_syntax"],
    ["select 0x10", "unsupported_number"],
    ["select 017", "unsupported_number"],
    ["select 99999999999999999999", "number_out_of_range"],
    ["with recursive r as (select 1) select 1", "unsupported_syntax"],
    ["with 1 as x select x", "unsupported_syntax"],
    ["select a from t group by cube(a)", "unsupported_syntax"],
    ["select a from t group by all", "unsupported_syntax"],
    ["select a[1:2]", "unsupported_syntax"],
    ["select count() filter (where a)", "unsupported_syntax"],
    ["select DATE '2026-01-01'", "unsupported_syntax"],
    ["select 1 as team_id", "reserved_alias"],
    ["select 1 as except", "syntax_error"],
    ["select 1::with", "syntax_error"],
    ["(select 1 order by a) order by b", "unsupported_syntax"],
    ["select 'abc", "unclosed_quote"],
    ["select a § b", "unexpected_character"],
    ["select a from t where", "syntax_error"],
    ["select distinct on (a) a from t", "unsupported_syntax"],
    ["select a from t join u on a = b, v", "unsupported_syntax"],
  ])("%s → %s", (text, code) => {
    const error = failure(text);
    expect(error.status).toBe(400);
    expect(error.code).toBe(code);
  });

  it("points at the offending token by line and column", () => {
    const error = failure("select a\nfrom t\nwhere a in cohort 1");
    expect(error.position).toMatchObject({ line: 3, column: 12 });
  });

  it("refuses deep nesting before it can overflow the stack", () => {
    const deep = `select ${"(".repeat(200)}1${")".repeat(200)}`;
    expect(failure(deep).code).toBe("too_deeply_nested");
    expect(failure(`select ${"not ".repeat(200)}1`).code).toBe(
      "too_deeply_nested",
    );
    expect(
      failure(`select ${"(select ".repeat(100)}1${")".repeat(100)}`).code,
    ).toBe("too_deeply_nested");
  });

  it("refuses an over-long query", () => {
    expect(failure(`select '${"a".repeat(70_000)}'`).code).toBe(
      "query_too_long",
    );
  });
});
