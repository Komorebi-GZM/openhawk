import type { SelectQuery } from "./ast.ts";
import type { Position } from "./errors.ts";
import { invalidQuery } from "./errors.ts";
import type { Token } from "./lexer.ts";
import type { QueryValues } from "./values.ts";

const MAX_DEPTH = 64;

const KEYWORD_LIST =
  "ALL AND ANTI ANY ARRAY AS ASC ASCENDING ASOF BETWEEN BOTH BY CASE CAST COHORT COLLATE COLUMNS CROSS CUBE CURRENT DATE DESC DESCENDING DISTINCT ELSE END EXCEPT EXCLUDE EXTRACT FILL FILTER FINAL FIRST FOR FOLLOWING FROM FULL GROUP HAVING ID INTERPOLATE INTERSECT IS GROUPING IF IGNORE ILIKE INCLUDE IN INNER INTERVAL JOIN KEY LAMBDA LAST LEADING LEFT LIKE LIMIT LOCAL NAME NATURAL NOT NULLS OFFSET ON OR ORDER OUTER OVER PARTITION PIVOT POSITIONAL PRECEDING PREWHERE QUALIFY RANGE RECURSIVE REPLACE RETURN RIGHT ROLLUP ROW ROWS SAMPLE SELECT SEMI SETS SETTINGS STEP SUBSTRING THEN TIES TIME TIMESTAMP TOTALS TRAILING TRIM TRUNCATE TRY_CAST TO TOP UNBOUNDED UNION UNPIVOT USING VALUES WHEN WHERE WINDOW WITH ZONE SECOND MINUTE HOUR DAY WEEK MONTH QUARTER YEAR YYYY NULL INF INFINITY NAN";

export const KEYWORDS: ReadonlySet<string> = new Set(KEYWORD_LIST.split(" "));

export const ALIAS_KEYWORDS: ReadonlySet<string> = new Set([
  "DATE",
  "FIRST",
  "ID",
  "KEY",
]);

export const IMPLICIT_ALIAS_KEYWORDS: ReadonlySet<string> = new Set([
  "ASC",
  "ASCENDING",
  "COHORT",
  "DATE",
  "DESCENDING",
  "FINAL",
  "ID",
  "RETURN",
  "TOP",
  "TOTALS",
]);

export const NOT_A_FIELD: ReadonlySet<string> = new Set(
  "AND AS ASC ASCENDING BETWEEN BY CROSS DESC DESCENDING ELSE END EXCEPT FROM FULL GROUP HAVING ILIKE IN INNER INTERSECT IS JOIN LEFT LIKE LIMIT NOT NULLS OFFSET ON OR ORDER OVER QUALIFY RIGHT SELECT SETTINGS THEN UNION USING WHEN WHERE WINDOW WITH".split(
    " ",
  ),
);

interface Mark {
  readonly index: number;
  readonly depth: number;
}

export interface Cursor {
  readonly peek: (ahead?: number) => Token;
  readonly next: () => Token;
  readonly isWord: (word: string, ahead?: number) => boolean;
  readonly isOp: (op: string, ahead?: number) => boolean;
  readonly acceptWord: (word: string) => boolean;
  readonly acceptOp: (op: string) => boolean;
  readonly expectWord: (word: string) => Token;
  readonly expectOp: (op: string) => Token;
  readonly fail: (code: string, message: string, token?: Token) => never;
  readonly unsupported: (what: string) => never;
  readonly enter: () => void;
  readonly leave: () => void;
  readonly mark: () => Mark;
  readonly reset: (mark: Mark) => void;
  readonly values: QueryValues;
  selectSet: () => SelectQuery;
}

const describeToken = (token: Token): string => {
  if (token.kind === "eof") {
    return "the end of the query";
  }
  return token.kind === "string" ? "a string" : `'${token.text}'`;
};

export const makeCursor = (
  tokens: readonly Token[],
  values: QueryValues = {},
): Cursor => {
  let index = 0;
  let depth = 0;
  const last = tokens.at(-1);
  if (last === undefined) {
    throw new Error("tokenize always ends with an eof token");
  }
  const peek = (ahead = 0): Token => tokens[index + ahead] ?? last;
  const fail = (code: string, message: string, token?: Token): never => {
    const position: Position = (token ?? peek()).position;
    throw invalidQuery(code, message, position);
  };
  const isWord = (word: string, ahead = 0): boolean => {
    const token = peek(ahead);
    return token.kind === "word" && token.upper === word;
  };
  const isOp = (op: string, ahead = 0): boolean => {
    const token = peek(ahead);
    return token.kind === "op" && token.text === op;
  };
  const next = (): Token => {
    const token = peek();
    index = Math.min(index + 1, tokens.length - 1);
    return token;
  };
  const expected = (what: string): never =>
    fail("syntax_error", `Expected ${what}, found ${describeToken(peek())}.`);
  return {
    peek,
    next,
    isWord,
    isOp,
    acceptWord: (word) => isWord(word) && Boolean(next()),
    acceptOp: (op) => isOp(op) && Boolean(next()),
    expectWord: (word) => (isWord(word) ? next() : expected(word)),
    expectOp: (op) => (isOp(op) ? next() : expected(`'${op}'`)),
    fail,
    unsupported: (what) =>
      fail("unsupported_syntax", `HawkQL doesn't support ${what}.`),
    enter: () => {
      depth += 1;
      if (depth > MAX_DEPTH) {
        fail(
          "too_deeply_nested",
          `The query nests deeper than ${MAX_DEPTH} levels.`,
        );
      }
    },
    leave: () => {
      depth -= 1;
    },
    mark: () => ({ index, depth }),
    reset: (mark) => {
      ({ index, depth } = mark);
    },
    values,
    selectSet: () => fail("internal", "No statement parser is attached."),
  };
};

// HogQLLexer.common.g4 tokens missing from HogQLParser.g4 `keyword`
export const NON_IDENTIFIERS: ReadonlySet<string> = new Set(
  "CATCH EXCEPT FINALLY FN FUN INTERSECT LET MATERIALIZED THROW TRY WHILE WITHIN INF INFINITY NAN NULL".split(
    " ",
  ),
);

const RESERVED_ALIASES: ReadonlySet<string> = new Set([
  "TRUE",
  "FALSE",
  "NULL",
  "TEAM_ID",
]);

export const isName = (token: Token): boolean =>
  token.kind === "qident" ||
  (token.kind === "word" && !NON_IDENTIFIERS.has(token.upper));

export const nameOf = (cursor: Cursor, what: string): string => {
  const token = cursor.peek();
  if (!isName(token)) {
    return cursor.fail(
      "syntax_error",
      `Expected ${what}, found ${describeToken(token)}.`,
    );
  }
  cursor.next();
  return token.text;
};

export const aliasOf = (cursor: Cursor, what: string): string => {
  const token = cursor.peek();
  if (token.kind === "word" && RESERVED_ALIASES.has(token.upper)) {
    return cursor.fail(
      "reserved_alias",
      `"${token.text}" can't be an alias; it's a reserved keyword.`,
    );
  }
  return nameOf(cursor, what);
};
