import type { Cell, Context, Row } from "./bookshop-model.ts";
import {
  byDesc,
  byText,
  counted,
  dayIn,
  days,
  groupBy,
  latest,
  prop,
  sumOf,
  toFloat,
  zone,
} from "./bookshop-model.ts";

const saves = (context: Context, window?: number) =>
  context.rows.filter(
    (row) =>
      row.event === "wishlist saved" &&
      (window === undefined || row.ms >= context.since(window)),
  );
const wishlists = (context: Context, window?: number) => [
  ...groupBy(saves(context, window), (row) => row.distinctId).values(),
];
const lastValue = (rows: readonly Row[], key: string) =>
  latest(rows, (row) => prop(row, key), 1);

const currentWishlists = (context: Context): Cell[][] => {
  const current = wishlists(context)
    .map((rows) => ({
      first: Math.min(...rows.map((row) => row.ms)),
      last: Math.max(...rows.map((row) => row.ms)),
      books: toFloat(lastValue(rows, "books")) ?? 0,
      shared: lastValue(rows, "shared") === "true",
      tags: lastValue(rows, "tags") ?? "",
    }))
    .filter((list) => list.last >= context.since(7));
  return [
    [
      current.length,
      sumOf(current.map((list) => list.books)),
      counted(current, (list) => list.first >= context.since(7)),
      counted(current, (list) => list.shared),
      counted(current, (list) => !["", "[]"].includes(list.tags)),
    ],
  ];
};

const wishlistReminders = (context: Context): Cell[][] => {
  const reminders = wishlists(context, days(context)).map(
    (rows) =>
      sumOf(rows.map((row) => toFloat(prop(row, "reminders")) ?? 0)) ?? 0,
  );
  return [[counted(reminders, (sent) => sent > 0), sumOf(reminders)]];
};

const formatOf = (rows: readonly Row[], pick: 1 | -1) =>
  latest(rows, (row) => prop(row, "format"), pick)?.toLowerCase() ?? "";
const isPaper = (format: string) => format === "paper";
const isNeither = (format: string) => !["paper", "audio"].includes(format);

const wishlistsSavedByDay = (context: Context): Cell[][] => {
  const formats = Map.groupBy(
    [
      ...groupBy(
        saves(context, days(context)),
        (row) => `${dayIn(row.ms, zone(context))}|${row.distinctId}`,
      ),
    ],
    ([key]) => key.slice(0, 10),
  );
  return [...formats]
    .map(([day, lists]): Cell[] => [
      day,
      lists.length,
      counted(lists, ([, rows]) => isPaper(formatOf(rows, 1))),
      counted(lists, ([, rows]) => isNeither(formatOf(rows, 1))),
    ])
    .toSorted(byText(0));
};

const wishlistsStartedByDay = (context: Context): Cell[][] => {
  const started = wishlists(context)
    .map((rows) => ({ first: Math.min(...rows.map((row) => row.ms)), rows }))
    .filter(({ first }) => first >= context.since(days(context)));
  return [...Map.groupBy(started, ({ first }) => dayIn(first, zone(context)))]
    .map(([day, lists]): Cell[] => [
      day,
      counted(lists, ({ rows }) => isPaper(formatOf(rows, -1))),
      counted(lists, ({ rows }) => isNeither(formatOf(rows, -1))),
    ])
    .toSorted(byText(0));
};

const tally = (labels: readonly (string | null)[]): Cell[][] =>
  [...Map.groupBy(labels, (label) => label)]
    .map(([label, same]): Cell[] => [label, same.length])
    .toSorted((left, right) => byDesc(1)(left, right) || byText(0)(left, right))
    .slice(0, 15);

const wishlistsBy = (context: Context): Cell[][] =>
  tally(
    wishlists(context, 7).map((rows) =>
      lastValue(rows, context.params.facet ?? ""),
    ),
  );

const wishlistTags = (context: Context): Cell[][] =>
  tally(
    wishlists(context, 7).flatMap((rows) => {
      const tags: unknown = JSON.parse(lastValue(rows, "tags") ?? "[]");
      return Array.isArray(tags)
        ? tags.map((tag) => JSON.stringify(tag).replaceAll('"', ""))
        : [];
    }),
  );

export const wishlistModels: Readonly<
  Record<string, (context: Context) => Cell[][]>
> = {
  currentWishlists,
  wishlistReminders,
  wishlistsSavedByDay,
  wishlistsStartedByDay,
  wishlistsBy,
  wishlistTags,
};
