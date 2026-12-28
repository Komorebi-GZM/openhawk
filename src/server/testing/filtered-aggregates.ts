import { closing } from "./sql-spans.ts";

const SUBQUERY = /\(\s*(?:SELECT|WITH)\b/gu;
const AGGREGATE =
  /\b(?:count|sum|avg|min|max|median|stddev|variance|bool_and|bool_or|array_agg|string_agg|first_value|last_value|approx_\w+)\(/u;

const losesItsFilter = (query: string): boolean =>
  query
    .split(" UNION ALL ")
    .some(
      (select) =>
        select.includes(' AS "') &&
        !/\b(?:GROUP BY|LIMIT|OVER)\b/u.test(select) &&
        AGGREGATE.test(select),
    );

export const checkFilteredAggregates = (sql: string) => {
  let left = sql.replaceAll(/'(?:''|[^'])*'/gu, "''");
  for (;;) {
    const at = [...left.matchAll(SUBQUERY)].at(-1)?.index;
    if (at === undefined) {
      return;
    }
    const end = closing(left, at);
    const query = left.slice(at + 1, end - 1);
    if (losesItsFilter(query)) {
      throw new Error(
        `R2 SQL runs a filter on a constant below this aggregate, which then still gives its one row; it needs LIMIT 1: ${query}`,
      );
    }
    left = `${left.slice(0, at)}()${left.slice(end)}`;
  }
};
