export type Cell = string | number | null;
export interface ModelParams {
  readonly days?: number;
  readonly zone?: string;
  readonly facet?: string;
}

export const DAY_MS = 86_400_000;
const FIRST_SEEN_SINCE = Date.parse("2026-09-01T00:00:00Z");

export interface Row {
  readonly event: string;
  readonly distinctId: string;
  readonly ms: number;
  readonly properties: Readonly<Record<string, unknown>>;
}

export const prop = (row: Row, key: string): string | null => {
  const value = row.properties[key];
  if (value === undefined || value === null) {
    return null;
  }
  return typeof value === "string" ? value : JSON.stringify(value);
};

export const toFloat = (text: string | null): number | null =>
  text !== null && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(text)
    ? Number(text)
    : null;

export const dayIn = (ms: number, zone: string): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);

export const sumOf = (values: readonly (number | null)[]): number | null => {
  const present = values.filter((value) => value !== null);
  return present.length === 0
    ? null
    : present.reduce((total, value) => total + value, 0);
};

export const groupBy = <Key extends string>(
  rows: readonly Row[],
  keyOf: (row: Row) => Key,
): Map<Key, Row[]> => {
  const groups = new Map<Key, Row[]>();
  for (const row of rows) {
    const key = keyOf(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return groups;
};

export const latest = (
  rows: readonly Row[],
  value: (row: Row) => string | null,
  pick: 1 | -1,
): string | null => {
  let best: { ms: number; value: string } | undefined;
  for (const row of rows) {
    const current = value(row);
    if (
      current !== null &&
      (best === undefined || (row.ms - best.ms) * pick > 0)
    ) {
      best = { ms: row.ms, value: current };
    }
  }
  return best?.value ?? null;
};

export const byDesc =
  (index: number) =>
  (left: readonly Cell[], right: readonly Cell[]): number =>
    Number(right[index]) - Number(left[index]);
export const byText =
  (index: number) =>
  (left: readonly Cell[], right: readonly Cell[]): number =>
    String(left[index]).localeCompare(String(right[index]));

export interface Context {
  readonly rows: readonly Row[];
  readonly since: (days: number) => number;
  readonly params: ModelParams;
}

const shopOf = (row: Row): string => {
  const groups: unknown = row.properties["$groups"];
  const value: unknown =
    typeof groups === "object" && groups !== null
      ? Reflect.get(groups, "organization")
      : undefined;
  return typeof value === "string" ? value : "";
};

const first = (rows: readonly Row[], value: (row: Row) => string | null) => {
  const [row] = rows;
  return row === undefined ? null : value(row);
};

export const counted = <Item>(
  items: readonly Item[],
  test: (item: Item) => boolean,
) => items.filter((item) => test(item)).length;

export const days = (context: Context): number => context.params.days ?? 0;
export const zone = (context: Context): string => context.params.zone ?? "UTC";

const orders = (context: Context, window?: number) =>
  context.rows.filter(
    (row) =>
      row.event === "book bought" &&
      (window === undefined || row.ms >= context.since(window)),
  );
const total = (rows: readonly Row[], key: string) =>
  sumOf(rows.map((row) => toFloat(prop(row, key))));

const salesByGenre = (context: Context): Cell[][] =>
  [
    ...groupBy(orders(context, days(context)), (row) =>
      JSON.stringify(prop(row, "genre")),
    ),
  ]
    .map(([, rows]): Cell[] => [
      first(rows, (row) => prop(row, "genre")),
      rows.length,
      total(rows, "copies"),
      total(rows, "price"),
    ])
    .toSorted(byDesc(2));

const isAudio = (row: Row) => prop(row, "format") === "audio";

const salesByDay = (context: Context): Cell[][] =>
  [
    ...groupBy(orders(context, days(context)), (row) =>
      dayIn(row.ms, zone(context)),
    ),
  ]
    .map(([day, rows]): Cell[] => [
      day,
      total(rows, "price"),
      counted(rows, (row) => isAudio(row)),
      counted(rows, (row) => !isAudio(row)),
    ])
    .toSorted(byText(0));

const copiesByShopDay = (context: Context): Cell[][] =>
  [
    ...groupBy(orders(context, days(context)), (row) =>
      JSON.stringify([shopOf(row), dayIn(row.ms, "UTC")]),
    ),
  ].map(([, rows]): Cell[] => [
    first(rows, (row) => shopOf(row)),
    first(rows, (row) => dayIn(row.ms, "UTC")),
    total(rows, "copies"),
  ]);

const copiesByShop = (context: Context): Cell[][] =>
  [...groupBy(orders(context), (row) => shopOf(row))].map(
    ([shop, rows]): Cell[] => [shop, total(rows, "copies")],
  );

const topAuthors = (context: Context): Cell[][] =>
  [
    ...groupBy(orders(context, days(context)), (row) =>
      JSON.stringify(prop(row, "author")),
    ),
  ]
    .map(([, rows]): Cell[] => [
      first(rows, (row) => prop(row, "author")),
      rows.length,
    ])
    .toSorted((left, right) => byDesc(1)(left, right) || byText(0)(left, right))
    .slice(0, 3);

const STEPS = new Set([
  "sample read",
  "book bought",
  "book reviewed",
  "book returned",
]);

const samplesAndSales = (context: Context): Cell[][] => {
  const people = [
    ...groupBy(
      context.rows.filter(
        (row) => STEPS.has(row.event) && row.ms >= context.since(days(context)),
      ),
      (row) => row.distinctId,
    ).values(),
  ].map((rows) => new Set(rows.map((row) => row.event)));
  return [
    [
      people.length,
      counted(
        people,
        (did) => did.has("sample read") && did.has("book bought"),
      ),
      counted(
        people,
        (did) => did.has("sample read") && !did.has("book bought"),
      ),
      counted(
        people,
        (did) =>
          did.has("book bought") &&
          did.has("book reviewed") &&
          !did.has("book returned"),
      ),
    ],
  ];
};

const browsed = (row: Row) =>
  prop(row, "$lib") === "web" &&
  prop(row, "$is_identified") === "true" &&
  !row.event.startsWith("staff ");
const bought = (row: Row) =>
  row.event === "book bought" && prop(row, "format") !== "gift card";

const firstVisits = (context: Context): ReadonlyMap<string, number> => {
  const visits = new Map<string, number>();
  for (const row of context.rows) {
    if (
      row.ms >= FIRST_SEEN_SINCE &&
      Buffer.byteLength(row.distinctId) === 12
    ) {
      visits.set(
        row.distinctId,
        Math.min(visits.get(row.distinctId) ?? row.ms, row.ms),
      );
    }
  }
  return visits;
};

const shoppersByDay = (context: Context): Cell[][] => {
  const visits = firstVisits(context);
  const personDays = [
    ...groupBy(
      context.rows.filter(
        (row) =>
          row.ms >= context.since(days(context)) &&
          (browsed(row) || bought(row)) &&
          visits.has(row.distinctId),
      ),
      (row) => `${dayIn(row.ms, zone(context))}|${row.distinctId}`,
    ),
  ].map(([key, rows]) => ({
    day: key.slice(0, 10),
    browsed: rows.some((row) => browsed(row)),
    bought: rows.some((row) => bought(row)),
    regular: rows.some(
      (row) => (visits.get(row.distinctId) ?? Infinity) <= row.ms - 14 * DAY_MS,
    ),
  }));
  return [...new Set(personDays.map((item) => item.day))]
    .toSorted()
    .map((day): Cell[] => {
      const people = personDays.filter((item) => item.day === day);
      return [
        day,
        people.length,
        counted(people, (person) => person.browsed),
        counted(people, (person) => person.bought),
        counted(people, (person) => person.browsed && person.bought),
        counted(people, (person) => person.regular),
        counted(people, (person) => person.bought && person.regular),
      ];
    });
};

const buyersInWindow = (context: Context): Cell[][] => {
  const visits = firstVisits(context);
  const end = context.since(0) - (context.since(0) % DAY_MS);
  const start = end - days(context) * DAY_MS;
  const buyers = [
    ...groupBy(
      orders(context).filter(
        (row) => row.ms >= start && row.ms < end && visits.has(row.distinctId),
      ),
      (row) => row.distinctId,
    ),
  ].map(([person, rows]) => ({
    orders: counted(rows, (row) => bought(row)),
    audio: rows.some((row) => isAudio(row)),
    known: (visits.get(person) ?? Infinity) < start,
  }));
  return [
    [
      buyers.length,
      sumOf(buyers.map((buyer) => buyer.orders)),
      counted(buyers, (buyer) => buyer.orders > 1),
      counted(buyers, (buyer) => buyer.audio),
      counted(buyers, (buyer) => buyer.known),
    ],
  ];
};

export const shoppingModels: Readonly<
  Record<string, (context: Context) => Cell[][]>
> = {
  salesByGenre,
  salesByDay,
  copiesByShopDay,
  copiesByShop,
  topAuthors,
  samplesAndSales,
  shoppersByDay,
  buyersInWindow,
};
