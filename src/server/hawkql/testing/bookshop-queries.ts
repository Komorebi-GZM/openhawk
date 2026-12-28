import {
  onePassCurrentWishlists,
  onePassShoppersByDay,
  onePassWishlistTags,
} from "./bookshop-one-pass.ts";

const DAY_MS = 86_400_000;
const WINDOW_END = Date.parse("2026-12-15T00:00:00Z");
const FACETS = ["format", "language"] as const;

const DAYS = [1, 7, 8, 14, 28, 30, 40, 90, 365, 3650] as const;
const ZONES = ["UTC", "America/New_York"] as const;

const salesByGenre = (days: number) => `
    SELECT toString(properties.genre) AS genre,
           count() AS orders,
           sum(toFloat(properties.copies)) AS copies,
           sum(toFloat(properties.price)) AS takings
    FROM events
    WHERE event = 'book bought'
      AND timestamp >= now() - INTERVAL ${days} DAY
    GROUP BY genre ORDER BY copies DESC
  `;

const salesByDay = (days: number, zone: string) => `
    SELECT toString(toDate(toTimeZone(timestamp, '${zone}'))) AS day,
           sum(toFloat(properties.price)) AS takings,
           countIf(toString(properties.format) = 'audio') AS audio,
           countIf(toString(properties.format) != 'audio') AS other_formats
    FROM events
    WHERE event = 'book bought'
      AND timestamp >= now() - INTERVAL ${days} DAY
    GROUP BY day ORDER BY day
    LIMIT 10000
  `;

const copiesByShopDay = (days: number) => `
    SELECT toString($group_0) AS shop,
           toString(toDate(timestamp)) AS day,
           sum(toFloat(properties.copies)) AS copies
    FROM events
    WHERE event = 'book bought'
      AND timestamp >= now() - INTERVAL ${days} DAY
    GROUP BY shop, day
    LIMIT 200000
  `;

const copiesByShop = () => `
    SELECT toString($group_0) AS shop,
           sum(toFloat(properties.copies)) AS copies
    FROM events
    WHERE event = 'book bought'
    GROUP BY shop
    LIMIT 200000
  `;

const topAuthors = (days: number) => `
    SELECT toString(properties.author) AS author, count() AS orders
    FROM events
    WHERE event = 'book bought'
      AND timestamp >= now() - INTERVAL ${days} DAY
    GROUP BY author ORDER BY orders DESC, author LIMIT 3
  `;

const samplesAndSales = (days: number) => `
    SELECT count() AS people,
           countIf(sampled AND bought) AS sampled_and_bought,
           countIf(sampled AND NOT bought) AS only_sampled,
           countIf(bought AND reviewed AND NOT returned) AS happy_reviewers
    FROM (
      SELECT person_id,
             max(event = 'sample read') AS sampled,
             max(event = 'book bought') AS bought,
             max(event = 'book reviewed') AS reviewed,
             max(event = 'book returned') AS returned
      FROM events
      WHERE event IN ('sample read', 'book bought', 'book reviewed', 'book returned')
        AND timestamp >= now() - INTERVAL ${days} DAY
      GROUP BY person_id
    )
  `;

const browsed = `(toString(e.properties.$lib) = 'web'
  AND toString(e.properties.$is_identified) = 'true'
  AND e.event NOT LIKE 'staff %')`;
const bought = `(e.event = 'book bought'
  AND toString(e.properties.format) != 'gift card')`;
const FIRST_VISITS = `
        SELECT person_id, min(timestamp) AS first_seen
        FROM events
        WHERE timestamp >= toDateTime('2026-09-01 00:00:00')
          AND length(distinct_id) = 12
        GROUP BY person_id`;

const shoppersByDay = (days: number, zone: string) => `
    SELECT day,
           count() AS shoppers,
           countIf(browsed) AS browsers,
           countIf(bought) AS buyers,
           countIf(browsed AND bought) AS browsed_and_bought,
           countIf(regular) AS regulars,
           countIf(bought AND regular) AS regular_buyers
    FROM (
      SELECT toString(toDate(toTimeZone(e.timestamp, '${zone}'))) AS day,
             e.person_id,
             max(${browsed}) AS browsed,
             max(${bought}) AS bought,
             max(f.first_seen <= e.timestamp - INTERVAL 14 DAY) AS regular
      FROM events e
      INNER JOIN (${FIRST_VISITS}
      ) f ON f.person_id = e.person_id
      WHERE e.timestamp >= now() - INTERVAL ${days} DAY
        AND (${browsed} OR ${bought})
      GROUP BY day, e.person_id
    )
    GROUP BY day ORDER BY day
    LIMIT 10000
  `;

const chTime = (ms: number) =>
  new Date(ms).toISOString().slice(0, 19).replace("T", " ");

const buyersInWindow = (days: number) => {
  const start = chTime(WINDOW_END - days * DAY_MS);
  return `
    SELECT count() AS buyers,
           sum(orders) AS total_orders,
           countIf(orders > 1) AS repeat_buyers,
           countIf(audio) AS audio_buyers,
           countIf(first_seen < toDateTime('${start}', 'UTC')) AS known_before
    FROM (
      SELECT e.person_id,
             countIf(${bought}) AS orders,
             max(toString(e.properties.format) = 'audio') AS audio,
             any(f.first_seen) AS first_seen
      FROM events e
      INNER JOIN (${FIRST_VISITS}
      ) f ON f.person_id = e.person_id
      WHERE e.timestamp >= toDateTime('${start}', 'UTC')
        AND e.timestamp < toDateTime('${chTime(WINDOW_END)}', 'UTC')
        AND e.event = 'book bought'
      GROUP BY e.person_id
    )
  `;
};

const currentWishlists = () => `
    SELECT count() AS wishlists,
           sum(books) AS books,
           countIf(first_saved >= now() - INTERVAL 7 DAY) AS new_wishlists,
           countIf(shared) AS shared_wishlists,
           countIf(tags NOT IN ('', '[]')) AS tagged
    FROM (
      SELECT distinct_id,
             min(timestamp) AS first_saved,
             max(timestamp) AS last_saved,
             ifNull(argMax(toFloat(properties.books), timestamp), 0) AS books,
             toString(argMax(properties.shared, timestamp)) = 'true' AS shared,
             ifNull(toString(argMax(properties.tags, timestamp)), '') AS tags
      FROM events
      WHERE event = 'wishlist saved'
      GROUP BY distinct_id
    )
    WHERE last_saved >= now() - INTERVAL 7 DAY
  `;

const wishlistReminders = (days: number) => `
    SELECT countIf(reminders > 0) AS reminded, sum(reminders) AS reminders
    FROM (
      SELECT distinct_id,
             sum(ifNull(toFloat(properties.reminders), 0)) AS reminders
      FROM events
      WHERE event = 'wishlist saved'
        AND timestamp >= now() - INTERVAL ${days} DAY
      GROUP BY distinct_id
    )
  `;

const FORMAT_COUNTS = `
           countIf(format = 'paper') AS paper,
           countIf(format NOT IN ('paper', 'audio')) AS neither`;

const wishlistsSavedByDay = (days: number, zone: string) => `
    SELECT day, count() AS saved,${FORMAT_COUNTS}
    FROM (
      SELECT toString(toDate(toTimeZone(timestamp, '${zone}'))) AS day,
             distinct_id,
             lower(argMax(toString(properties.format), timestamp)) AS format
      FROM events
      WHERE event = 'wishlist saved'
        AND timestamp >= now() - INTERVAL ${days} DAY
      GROUP BY day, distinct_id
    )
    GROUP BY day ORDER BY day
    LIMIT 10000
  `;

const wishlistsStartedByDay = (days: number, zone: string) => `
    SELECT toString(toDate(toTimeZone(first_saved, '${zone}'))) AS day,${FORMAT_COUNTS}
    FROM (
      SELECT distinct_id,
             min(timestamp) AS first_saved,
             lower(argMin(toString(properties.format), timestamp)) AS format
      FROM events
      WHERE event = 'wishlist saved'
      GROUP BY distinct_id
    )
    WHERE first_saved >= now() - INTERVAL ${days} DAY
    GROUP BY day ORDER BY day
    LIMIT 10000
  `;

const wishlistsBy = (facet: string) => `
    SELECT label, count() AS wishlists
    FROM (
      SELECT distinct_id,
             argMax(toString(properties.${facet}), timestamp) AS label
      FROM events
      WHERE event = 'wishlist saved'
        AND timestamp >= now() - INTERVAL 7 DAY
      GROUP BY distinct_id
    )
    GROUP BY label ORDER BY wishlists DESC LIMIT 15
  `;

const wishlistTags = () => `
    SELECT tag, count() AS wishlists
    FROM (
      SELECT replaceAll(arrayJoin(JSONExtractArrayRaw(tags)), '"', '') AS tag
      FROM (
        SELECT distinct_id,
               ifNull(toString(argMax(properties.tags, timestamp)), '[]') AS tags
        FROM events
        WHERE event = 'wishlist saved'
          AND timestamp >= now() - INTERVAL 7 DAY
        GROUP BY distinct_id
      )
    )
    GROUP BY tag ORDER BY wishlists DESC LIMIT 15
  `;

export interface BookshopQuery {
  readonly name: string;
  readonly form: "nested" | "one pass";
  readonly days?: number;
  readonly zone?: string;
  readonly facet?: string;
  readonly query: string;
}

type Build = (days: number, zone: string) => string;

interface Spec {
  readonly name: string;
  readonly form: BookshopQuery["form"];
  readonly build: Build;
  readonly days: boolean;
  readonly zone: boolean;
}

const spec = (
  name: string,
  build: Build,
  uses: Partial<Pick<Spec, "days" | "zone" | "form">> = {},
): Spec => ({
  name,
  build,
  form: uses.form ?? "nested",
  days: uses.days ?? false,
  zone: uses.zone ?? false,
});

const SPECS: readonly Spec[] = [
  spec("salesByGenre", salesByGenre, { days: true }),
  spec("salesByDay", salesByDay, { days: true, zone: true }),
  spec("copiesByShopDay", copiesByShopDay, { days: true }),
  spec("copiesByShop", copiesByShop),
  spec("topAuthors", topAuthors, { days: true }),
  spec("samplesAndSales", samplesAndSales, { days: true }),
  spec("shoppersByDay", shoppersByDay, { days: true, zone: true }),
  spec("buyersInWindow", buyersInWindow, { days: true }),
  spec("currentWishlists", currentWishlists),
  spec("wishlistReminders", wishlistReminders, { days: true }),
  spec("wishlistsSavedByDay", wishlistsSavedByDay, { days: true, zone: true }),
  spec("wishlistsStartedByDay", wishlistsStartedByDay, {
    days: true,
    zone: true,
  }),
  spec("wishlistTags", wishlistTags),
  spec("shoppersByDay", onePassShoppersByDay, {
    days: true,
    zone: true,
    form: "one pass",
  }),
  spec("currentWishlists", onePassCurrentWishlists, { form: "one pass" }),
  spec("wishlistTags", onePassWishlistTags, { form: "one pass" }),
];

const variants = (
  item: Spec,
  days: readonly number[],
  zones: readonly string[],
): BookshopQuery[] =>
  (item.days ? days : [0]).flatMap((day) =>
    (item.zone ? zones : ["UTC"]).map((zone) => {
      const variant: BookshopQuery = {
        name: item.name,
        form: item.form,
        query: item.build(day, zone),
      };
      return Object.assign(
        variant,
        item.days ? { days: day } : {},
        item.zone ? { zone } : {},
      );
    }),
  );

export const bookshopQueries = (
  days: readonly number[] = DAYS,
  zones: readonly string[] = ZONES,
): BookshopQuery[] => [
  ...SPECS.flatMap((item) => variants(item, days, zones)),
  ...FACETS.map((facet) => ({
    name: "wishlistsBy",
    form: "nested" as const,
    facet,
    query: wishlistsBy(facet),
  })),
];

export const bookshopQuery = (name: string, days = 30): string => {
  const found = bookshopQueries([days]).find((item) => item.name === name);
  if (!found) {
    throw new Error(`no bookshop query ${name}`);
  }
  return found.query;
};

export const queryLabel = (item: BookshopQuery): string =>
  [item.name, item.form, item.days, item.zone, item.facet]
    .filter((part) => part !== undefined)
    .join(" ");
