import { Effect, Schema, SchemaGetter } from "effect";

import type { ProjectFilter } from "../../projects/projects.ts";
import { cleanText } from "../lib/clean-text.ts";
import { queryDecoder, Text } from "./decoding.ts";
import { searchOf } from "./pagination.ts";

export const ANY_PROJECT: ProjectFilter = {
  search: "",
  tags: [],
  anyTag: false,
};

const MAX_TAGS = 20;
const MATCH_MODES = ["all", "any"];

const Tags = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Array(Schema.String).check(
      Schema.isMaxLength(MAX_TAGS, {
        message: `Filter by at most ${MAX_TAGS} tags at a time.`,
      }),
    ),
    {
      decode: SchemaGetter.transform((text) =>
        [
          ...new Set(
            cleanText(text)
              .split(",")
              .map((tag) => tag.trim().toLowerCase()),
          ),
        ]
          .filter((tag) => tag !== "")
          .toSorted(),
      ),
      encode: SchemaGetter.transform((tags) => tags.join()),
    },
  ),
);

const decodeFilter = queryDecoder(
  Schema.Struct({
    search: Text,
    tags: Schema.optionalKey(Tags),
    tags_match: Text,
  }).check(
    Schema.makeFilter(
      ({ tags = [], tags_match: match = "all" }) =>
        tags.length === 0 ||
        MATCH_MODES.includes(match) || {
          path: ["tags_match"],
          issue: `Must be one of: ${MATCH_MODES.join(", ")}.`,
        },
    ),
  ),
);

export const projectFilter = (url: URL) =>
  Effect.map(
    decodeFilter(searchOf(url)),
    ({ search = "", tags = [], tags_match: match }): ProjectFilter => ({
      search: search.replaceAll("\0", "").trim(),
      tags,
      anyTag: match === "any" && tags.length > 0,
    }),
  );

interface Window {
  readonly limit: number;
  readonly offset: number;
  readonly count: number;
}

export const drfLinks = (base: URL, { limit, offset, count }: Window) => {
  const link = (pageOffset: number) => {
    const url = new URL(base);
    url.searchParams.set("limit", String(limit));
    if (pageOffset > 0) {
      url.searchParams.set("offset", String(pageOffset));
    } else {
      url.searchParams.delete("offset");
    }
    return url.toString();
  };
  return {
    next: offset + limit < count ? link(offset + limit) : null,
    previous: offset > 0 ? link(offset - limit) : null,
  };
};
