import { Clock, Effect, Option, Schema } from "effect";

import type {
  InsightFilter,
  InsightOrder,
} from "../../dashboards/dashboards.ts";
import { cleanText } from "../lib/clean-text.ts";
import { JsonFormat, queryDecoder, refusing, textWhere } from "./decoding.ts";
import type { InTimezone } from "./envelope.ts";
import { invalidInput } from "./errors.ts";
import type { INSIGHT_FILTERS } from "./insight-filter-names.ts";
import { UNSUPPORTED_FILTERS } from "./insight-filter-names.ts";
import { momentOf } from "./relative-dates.ts";
import { DashboardId, DashboardIds } from "./request-bodies.ts";
import { tagsOf } from "./tags.ts";

export type InsightQuery = Readonly<
  Partial<Record<(typeof INSIGHT_FILTERS)[number], string>>
>;

const FIELDS: ReadonlyMap<string, InsightOrder["field"]> = new Map([
  ["created_at", "createdAt"],
  ["last_modified_at", "lastModifiedAt"],
  ["name", "name"],
]);

export const NEWEST: InsightOrder = {
  field: "lastModifiedAt",
  descending: true,
};

const orderOf = (text = ""): InsightOrder | undefined => {
  if (text === "") {
    return undefined;
  }
  const field = FIELDS.get(text.replace(/^-/u, ""));
  return field === undefined
    ? undefined
    : { field, descending: text.startsWith("-") };
};

const decodeFilters = queryDecoder(
  Schema.Struct({
    ...refusing(
      UNSUPPORTED_FILTERS,
      ["", "[]", "0", "false"],
      (name) => `OpenHawk can't filter insights by ${name}.`,
    ),
    format: JsonFormat,
    order: textWhere(
      (order) =>
        order === "" ||
        orderOf(order) !== undefined ||
        `order must be one of ${[...FIELDS.keys()].join(", ")}, with a leading minus for descending order.`,
    ),
  }),
);

const decodeList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const listOf = (name: string, text: string | undefined, message: string) =>
  text === undefined || text === ""
    ? Effect.succeed(null)
    : Option.match(decodeList(text), {
        onNone: () => Effect.fail(invalidInput(message, name)),
        onSome: (items) => Effect.succeed(items.length === 0 ? null : items),
      });

const decodeDashboards = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([DashboardIds, DashboardId])),
);

const dashboardsOf = (text = "") => {
  if (text === "") {
    return Effect.succeed(null);
  }
  return Option.match(decodeDashboards(text), {
    onNone: () =>
      Effect.fail(
        invalidInput(
          "dashboards must be a JSON list of dashboard IDs, as [1,2].",
          "dashboards",
        ),
      ),
    onSome: (decoded) => {
      const ids = typeof decoded === "number" ? [decoded] : decoded;
      return Effect.succeed(ids.length === 0 ? null : ids);
    },
  });
};

const TRUE_TEXT = new Set(["1", "on", "t", "true", "y", "yes"]);

export const insightFilters = (
  { projectId, timezone }: InTimezone,
  asked: InsightQuery,
  viewer: string | null,
) =>
  Effect.gen(function* readFilters() {
    const { order } = yield* decodeFilters(asked);
    const now = yield* Clock.currentTimeMillis;
    const momentIn = (name: keyof InsightQuery) => {
      const text = asked[name];
      return text === undefined
        ? Effect.succeed(null)
        : momentOf(name, text, { now, timezone });
    };
    const authors = yield* listOf(
      "created_by",
      asked.created_by,
      'created_by must be a JSON list of the uuid of users, as ["<created_by.uuid>"]. OpenHawk has no numeric user IDs.',
    );
    const tags = yield* listOf(
      "tags",
      asked.tags,
      'tags must be a JSON list of tag names, as ["growth"].',
    );
    const own = asked.user === undefined ? null : [viewer ?? ""];
    const unsaved =
      asked.saved !== undefined && !TRUE_TEXT.has(asked.saved.toLowerCase());
    const filter: InsightFilter = {
      projectId,
      shortId: asked.short_id === undefined ? null : cleanText(asked.short_id),
      dashboardIds: yield* dashboardsOf(asked.dashboards),
      ids: unsaved ? [] : null,
      createdByIds:
        own === null || authors === null
          ? (own ?? authors)
          : own.filter((id) => authors.includes(id)),
      tags: tags === null ? null : tagsOf(tags),
      favorited: asked.favorited !== undefined,
      created: {
        after: yield* momentIn("created_date_from"),
        before: yield* momentIn("created_date_to"),
      },
      modified: {
        after: yield* momentIn("date_from"),
        before: yield* momentIn("date_to"),
      },
    };
    return { filter, order: orderOf(order) };
  });
