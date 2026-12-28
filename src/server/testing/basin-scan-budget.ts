import { normalizeLakeTimestamp } from "../../cloud/lake/lake-timestamp.ts";

export const r2Timestamp = (text: string): string | null => {
  const normalized = normalizeLakeTimestamp(text);
  return normalized === null ? null : `${normalized.slice(0, 23)}000Z`;
};

const TIME_LITERAL =
  /'(?<text>\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?)'/gu;

export const typedTimeLiterals = (query: string): string =>
  query.replaceAll(TIME_LITERAL, (literal: string, text: string) => {
    const typed = r2Timestamp(text.length === 10 ? `${text}T00:00:00Z` : text);
    return typed === null ? literal : `'${typed}'`;
  });

export const scanBudget = {
  pinRows: 10_000_001,
  operatorRows: 70_000_000,
  enforce: true,
  countRunning: true,
};

const RANKING = new Set([
  "row_number",
  "rank",
  "dense_rank",
  "percent_rank",
  "cume_dist",
  "ntile",
  "lag",
  "lead",
]);

const SQL_TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|[A-Za-z_][\w$]*|\S/gu;
const wordsOf = (query: string): string[] =>
  [...query.matchAll(SQL_TOKEN)]
    .map((match) => match[0])
    .filter((token) => !token.startsWith("--"))
    .map((token) => {
      if (token.startsWith('"')) {
        return token.slice(1, -1).replaceAll('""', '"').toLowerCase();
      }
      return token.startsWith("'") ? "'" : token.toLowerCase();
    });

const MANY = 1000;

const depthStep = (word: string | undefined, up: string, down: string) => {
  if (word === up) {
    return 1;
  }
  return word === down ? -1 : 0;
};

const closing = (words: readonly string[], open: number): number => {
  let depth = 0;
  for (let at = open; at < words.length; at += 1) {
    depth += depthStep(words[at], "(", ")");
    if (depth === 0) {
      return at;
    }
  }
  return words.length - 1;
};

interface Scope {
  select: number;
  ctes: Map<string, () => Cost>;
}

interface Cost {
  operators: number;
  scans: number;
}

const costOf = (words: readonly string[], outer: readonly Scope[]): Cost => {
  const specs = new Set<string>();
  let reads = 0;
  let scans = 0;
  const scopes: Scope[] = [...outer, { select: -1, ctes: new Map() }];
  const base = outer.length;
  let selects = 0;
  const resolve = (name: string) =>
    scopes.findLast((scope) => scope.ctes.has(name))?.ctes.get(name);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (word === "(") {
      scopes.push({ select: -1, ctes: new Map() });
    } else if (word === ")") {
      if (scopes.length > base + 1) {
        scopes.pop();
      }
    } else if (word === "select") {
      const top = scopes.at(-1);
      if (top !== undefined) {
        selects += 1;
        top.select = selects;
      }
    } else if (word === "with") {
      const recursive = words[index + 1] === "recursive";
      let at = index + 1 + (recursive ? 1 : 0);
      const level = scopes.at(-1);
      for (;;) {
        const name = words[at] ?? "";
        let open = at + 1;
        while (open < words.length && words[open] !== "as") {
          open += 1;
        }
        open += 1;
        const close = closing(words, open);
        const body = words.slice(open + 1, close);
        const visible: Scope[] = recursive
          ? [...scopes]
          : [
              ...scopes.slice(0, -1),
              { select: -1, ctes: new Map(level?.ctes) },
            ];
        let state: "new" | "busy" | Cost = "new";
        level?.ctes.set(name, () => {
          if (state === "busy") {
            return { operators: MANY, scans: MANY };
          }
          if (state === "new") {
            state = "busy";
            state = costOf(body, visible);
          }
          return state;
        });
        index = close;
        if (words[close + 1] !== ",") {
          break;
        }
        at = close + 2;
        index = close + 1;
      }
    } else if (word === "over" && words[index + 1] === "(") {
      const end = closing(words, index + 1);
      const text = words.slice(index + 2, end).join(" ");
      const ordered = /\border by\b/u.test(text);
      const close = index - 1;
      let depth = 0;
      let open = close;
      for (; open >= 0; open -= 1) {
        depth += depthStep(words[open], ")", "(");
        if (depth === 0) {
          break;
        }
      }
      const fn = words[open - 1] ?? "";
      const ranking = RANKING.has(fn);
      const running =
        ordered && !ranking && !/\bunbounded following\b/u.test(text);
      if (
        !ordered ||
        /\bunbounded following\b/u.test(text) ||
        (running && scanBudget.countRunning)
      ) {
        const owner = scopes.findLast((scope) => scope.select !== -1);
        specs.add(
          `${owner?.select ?? 0}:${text.replace(/\border by\b.*$/u, "")}:${running ? "running" : "all"}`,
        );
      }
      index = end;
    } else if (
      ["from", "join", ","].includes(words[index - 1] ?? "") &&
      words[index + 1] !== "."
    ) {
      const cte = resolve(word);
      if (cte !== undefined) {
        const cost = cte();
        reads += cost.operators;
        scans += cost.scans;
      }
    } else if (
      word === "identity_state" &&
      words[index - 1] === "." &&
      words[index - 2] === "identity"
    ) {
      scans += 1;
    }
  }
  return {
    operators: Math.min(MANY, specs.size + reads),
    scans: Math.min(MANY, scans),
  };
};

export const unboundedWindowOperators = (query: string): number =>
  costOf(wordsOf(query), []).operators;

export const identityScans = (query: string): number =>
  costOf(wordsOf(query), []).scans;

export const r2SqlScanBudget = (query: string): string | undefined => {
  if (!scanBudget.enforce) {
    return undefined;
  }
  const { operators, scans } = costOf(wordsOf(query), []);
  return operators > 0 &&
    operators * Math.max(1, scans) * scanBudget.pinRows >
      scanBudget.operatorRows
    ? `scan budget exceeded: scanning too much data for ${operators} unbounded window operators. Reduce data with WHERE clauses`
    : undefined;
};
