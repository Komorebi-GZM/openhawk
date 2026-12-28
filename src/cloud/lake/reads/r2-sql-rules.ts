const R2_SQL_MAX_LIMIT = 10_000;

const R2_SQL_MAX_BOOLEAN_DEPTH = 64;

const R2_SQL_MAX_SET_OPERATIONS = 64;

type Token = "(" | ")" | "AND" | "OR" | "NOT" | "ATOM";

const tokensOf = (query: string): Token[] => {
  const tokens: Token[] = [];
  const pattern = /'(?:[^']|'')*'|"(?:[^"]|"")*"|\(|\)|[A-Za-z_][\w$]*|\S/gu;
  for (const match of query.matchAll(pattern)) {
    const text = match[0];
    const word = text.toUpperCase();
    if (text === "(" || text === ")") {
      tokens.push(text);
    } else if (word === "AND" || word === "OR" || word === "NOT") {
      tokens.push(word);
    } else if (tokens.at(-1) !== "ATOM") {
      tokens.push("ATOM");
    }
  }
  return tokens;
};

class DepthReader {
  private position = 0;
  private deepest = 0;
  private readonly tokens: readonly Token[];

  public constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  public readAll(): number {
    this.note(this.readChain("OR"));
    while (this.position < this.tokens.length) {
      this.position += 1;
      this.note(this.readChain("OR"));
    }
    return this.deepest;
  }

  private note(depth: number): void {
    this.deepest = Math.max(this.deepest, depth);
  }

  private readChain(operator: "AND" | "OR"): number {
    let depth = operator === "OR" ? this.readChain("AND") : this.readNegation();
    while (this.tokens[this.position] === operator) {
      this.position += 1;
      const next =
        operator === "OR" ? this.readChain("AND") : this.readNegation();
      depth = 1 + Math.max(depth, next);
    }
    return depth;
  }

  private readNegation(): number {
    if (this.tokens[this.position] === "NOT") {
      this.position += 1;
      return 1 + this.readNegation();
    }
    this.readOperand();
    return 0;
  }

  private readOperand(): void {
    for (;;) {
      const token = this.tokens[this.position];
      if (token === "(") {
        this.position += 1;
        this.note(this.readChain("OR"));
        while (
          this.position < this.tokens.length &&
          this.tokens[this.position] !== ")"
        ) {
          this.position += 1;
          this.note(this.readChain("OR"));
        }
        this.position += 1;
      } else if (token === "ATOM") {
        this.position += 1;
      } else {
        return;
      }
    }
  }
}

const booleanDepth = (query: string): number =>
  new DepthReader(tokensOf(query)).readAll();

const unquoted = (query: string) =>
  query.replaceAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"/gu, "''");

export const r2SqlRejection = (query: string): string | undefined => {
  if (/\bVALUES\b/iu.test(unquoted(query))) {
    return "invalid SQL: unsupported feature: VALUES clause is not supported";
  }
  if (/\bDISTINCT\s+ON\b/iu.test(query)) {
    return "DISTINCT ON over a subquery is refused by R2 SQL.";
  }
  const limits = [...query.matchAll(/\bLIMIT\s+(?<limit>\d+)/giu)].map(
    (match) => Number(match.groups?.["limit"]),
  );
  if (limits.some((limit) => limit < 1 || limit > R2_SQL_MAX_LIMIT)) {
    return `LIMIT must be from 1 to ${R2_SQL_MAX_LIMIT}.`;
  }
  const setOperations =
    unquoted(query).match(/\b(?:UNION|INTERSECT|EXCEPT)\b/giu)?.length ?? 0;
  if (setOperations > R2_SQL_MAX_SET_OPERATIONS) {
    return `query expression too deep: query set_operations ${R2_SQL_MAX_SET_OPERATIONS + 1} exceeds the limit of ${R2_SQL_MAX_SET_OPERATIONS}`;
  }
  const depth = booleanDepth(query);
  if (depth > R2_SQL_MAX_BOOLEAN_DEPTH) {
    return `query expression too deep: query boolean_operators ${R2_SQL_MAX_BOOLEAN_DEPTH + 1} exceeds the limit of ${R2_SQL_MAX_BOOLEAN_DEPTH}; rewrite the query with fewer nested expressions or set operations`;
  }
  return undefined;
};
