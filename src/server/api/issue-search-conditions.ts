import { Effect } from "effect";

import { sqlString } from "../../cloud/lake/lake-sql.ts";
import type { Engine } from "../hawkql/printer.ts";
import { spell } from "../hawkql/printer.ts";
import { literalTextProblem } from "./events-params.ts";

export const property = (engine: Engine, name: string) =>
  spell(engine, "json_text", ["properties", sqlString(name)]);

const asPattern = (text: string) =>
  text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);

const LISTS = [
  "$exception_types",
  "$exception_values",
  "$exception_sources",
  "$exception_functions",
];

const asStored = (name: string, text: string) =>
  LISTS.includes(name) ? JSON.stringify(text).slice(1, -1) : text;

export const contains = (
  engine: Engine,
  names: readonly string[],
  text: string,
) =>
  `(${names
    .map((name) =>
      spell(engine, "regex_match", [
        `coalesce(${property(engine, name)}, '')`,
        sqlString(asPattern(asStored(name, text))),
        "'is'",
      ]),
    )
    .join(" OR ")})`;

export const oneOf = (column: string, values: readonly string[]) =>
  `${column} IN (${values.map((value) => sqlString(value)).join(",")})`;

const listOf = (value: string | readonly string[] | undefined) => {
  if (value === undefined) {
    return [];
  }
  return typeof value === "string" ? [value] : value;
};

export const searchWords = (text: string) =>
  (text.match(/"[^"]*"|'[^']*'|\S+/gu) ?? [])
    .map((word) => word.replaceAll(/^['"]+|['"]+$/gu, ""))
    .filter((word) => word !== "");

const SEARCHED = [...LISTS, "email"];

export interface IssueFilters {
  readonly fingerprint?: string | readonly string[] | undefined;
  readonly library?: string | readonly string[] | undefined;
  readonly searchQuery?: string | undefined;
  readonly filePath?: string | undefined;
  readonly url?: string | undefined;
}

export const conditionsOf = (engine: Engine, search: IssueFilters) =>
  Effect.gen(function* readConditions() {
    const fingerprints = listOf(search.fingerprint);
    const libraries = listOf(search.library);
    const words = searchWords(
      `${search.searchQuery ?? ""} ${search.filePath ?? ""}`,
    );
    const url = search.url ?? "";
    const problem =
      literalTextProblem("fingerprint", fingerprints) ??
      literalTextProblem("library", libraries) ??
      literalTextProblem("searchQuery", words) ??
      literalTextProblem("url", [url]);
    if (problem !== undefined) {
      return yield* problem;
    }
    return [
      ...(fingerprints.length === 0
        ? []
        : [oneOf("fingerprint", fingerprints)]),
      ...(libraries.length === 0
        ? []
        : [oneOf(property(engine, "$lib"), libraries)]),
      ...words.map((word) => contains(engine, SEARCHED, word)),
      ...(url === "" ? [] : [contains(engine, ["$current_url"], url)]),
    ];
  });
