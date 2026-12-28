import { columnName } from "../hawkql/separate-names.ts";
import { closing } from "./sql-spans.ts";

export class SharedName extends Error {}

const QUOTED = `'(?:''|[^'])*'|"(?:""|[^"])*"`;
const TOKEN = new RegExp(`${QUOTED}|[()]|[^'"()]+`, "gu");
const TOTAL = new RegExp(
  String.raw`${QUOTED}|\b(?:count|sum|avg|min|max|approx_\w+|median|stddev|variance|bool_and|bool_or|array_agg|string_agg|\w+_value|row_number|\w*rank|cume_dist|ntile|lag|lead)\(`,
  "gu",
);

const selectsIn = (sql: string): string[] => {
  const selects: string[] = [];
  const open = [""];
  const keep = (text: string) => {
    open.push(`${open.pop() ?? ""}${text}`);
  };
  for (const [token] of sql.matchAll(TOKEN)) {
    if (token === "(") {
      open.push("");
    } else if (token === ")" && open.length > 1) {
      const inner = open.pop() ?? "";
      if (/^\s*(?:SELECT|WITH)\b/iu.test(inner)) {
        selects.push(inner);
        keep("(?)");
      } else {
        keep(`(${inner})`);
      }
    } else {
      keep(token);
    }
  }
  return [...selects, open.join("(")].flatMap((text) =>
    text.split(/\bUNION ALL\b/u),
  );
};

const itemsOf = (list: string): string[] => {
  const items = [""];
  let depth = 0;
  for (const [token] of list.matchAll(TOKEN)) {
    if (token === "(") {
      depth += 1;
    } else if (token === ")") {
      depth -= 1;
    }
    const [first = "", ...rest] =
      depth === 0 && !/^['"]/u.test(token) ? token.split(", ") : [token];
    items.push(`${items.pop() ?? ""}${first}`, ...rest);
  }
  return items;
};

const totalsOf = (select: string): string[] =>
  [...select.matchAll(TOTAL)].flatMap(({ 0: found, index }) => {
    if (/^['"]/u.test(found)) {
      return [];
    }
    let end = closing(select, index + found.length - 1);
    for (const more of [" FILTER (", " OVER ("]) {
      if (select.startsWith(more, end)) {
        end = closing(select, end + more.length - 1);
      }
    }
    return [select.slice(index, end)];
  });

const keysOf = (select: string): string[] => {
  const list =
    /\bGROUP BY (?!GROUPING SETS)(?<list>[\s\S]*?)(?: HAVING | ORDER BY | LIMIT |$)/u.exec(
      select,
    )?.groups?.["list"];
  const columns = itemsOf(
    select.replace(/^[\s\S]*?\bSELECT (?:DISTINCT )?/u, ""),
  );
  return list === undefined
    ? []
    : itemsOf(list).map((key) =>
        /^\d+$/u.test(key)
          ? (columns[Number(key) - 1] ?? key).replace(/ AS "[\s\S]*$/u, "")
          : key,
      );
};

export const refuseSharedNames = (sql: string): void => {
  for (const select of selectsIn(sql)) {
    for (const texts of [totalsOf(select), keysOf(select)]) {
      const seen = new Map<string, string>();
      for (const text of texts) {
        const name = columnName(text);
        if ((seen.get(name) ?? text) !== text) {
          throw new SharedName(
            `Schema contains duplicate unqualified field name "${name}"`,
          );
        }
        seen.set(name, text);
      }
    }
  }
};
