import { Effect, Option, Schema, SchemaTransformation } from "effect";

import { invalidInput } from "./errors.ts";

const PageNumber = Schema.String.check(Schema.isPattern(/^\d{1,15}$/u)).pipe(
  Schema.decodeTo(Schema.Number, SchemaTransformation.numberFromString),
);

const pageNumber = Schema.decodeUnknownOption(PageNumber);

type Params<Name extends string> = Readonly<
  Partial<Record<Name, string | undefined>>
>;

export interface Queried<Name extends string> {
  readonly query: Params<Name>;
}

export const searchOf = ({ searchParams }: URL): Params<string> =>
  Object.fromEntries([...searchParams].toReversed());

export const PageFields = {
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description: "How many results to return.",
    }),
  ),
  offset: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "How many results to skip.",
    }),
  ),
};

export interface PageQuery {
  readonly limit?: number;
  readonly offset?: number;
}

export const pageQuery = (query: Params<"limit" | "offset">): PageQuery => {
  const limit = Option.filter(pageNumber(query.limit), (value) => value > 0);
  const offset = pageNumber(query.offset);
  return {
    ...(Option.isSome(limit) ? { limit: limit.value } : {}),
    ...(Option.isSome(offset) ? { offset: offset.value } : {}),
  };
};

export const pageOf = (query: PageQuery, fallback: number, max: number) => ({
  limit: Math.min(query.limit ?? fallback, max),
  offset: query.offset ?? 0,
});

export const textParams = <Name extends string>(
  query: Params<Name>,
  names: readonly Name[],
): Partial<Record<Name, string>> => {
  const params: Partial<Record<Name, string>> = {};
  for (const name of names) {
    const value = query[name];
    if (value !== undefined) {
      params[name] = value;
    }
  }
  return params;
};

const pageLink =
  (base: URL) =>
  (limit: number, offset: number): string => {
    const link = new URL(base);
    link.searchParams.set("limit", String(limit));
    link.searchParams.set("offset", String(offset));
    return link.toString();
  };

const TOO_LONG_SEARCH = /^[^]{201}/u;

export const searchText = (search = "") =>
  TOO_LONG_SEARCH.test(search)
    ? Effect.fail(
        invalidInput("Search query must be 200 characters or fewer.", "search"),
      )
    : Effect.succeed(search.replaceAll("\0", "").trim());

interface CountedWindow {
  readonly limit: number;
  readonly offset: number;
  readonly count: number;
}

export const countedLinks = (
  base: URL,
  { limit, offset, count }: CountedWindow,
) => {
  const link = pageLink(base);
  return {
    next: offset + limit < count ? link(limit, offset + limit) : null,
    previous: offset > 0 ? link(limit, Math.max(offset - limit, 0)) : null,
  };
};

export const linkBase = (
  origin: string,
  path: string,
  params: Readonly<Record<string, string | number | undefined>>,
): URL => {
  const base = new URL(path, origin);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) {
      base.searchParams.set(name, String(value));
    }
  }
  return base;
};
