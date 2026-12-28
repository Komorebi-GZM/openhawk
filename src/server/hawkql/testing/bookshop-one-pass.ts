const BROWSED =
  "(toString(properties.$lib) = 'web' AND toString(properties.$is_identified) = 'true' AND event NOT LIKE 'staff %')";
const BOUGHT =
  "(event = 'book bought' AND toString(properties.format) != 'gift card')";
const MEMBER =
  "(timestamp >= toDateTime('2026-09-01 00:00:00') AND length(distinct_id) = 12)";

export const onePassShoppersByDay = (days: number, zone: string) => {
  const recent = `(timestamp >= now() - INTERVAL ${days} DAY)`;
  const shopped = `(${recent} AND (${BROWSED} OR ${BOUGHT}))`;
  return `
    SELECT day,
           count() AS shoppers,
           countIf(browsed) AS browsers, countIf(bought) AS buyers,
           countIf(browsed AND bought) AS browsed_and_bought,
           countIf(regular) AS regulars, countIf(bought AND regular) AS regular_buyers
    FROM (
      SELECT day, browsed, bought, first_seen <= last_shopped - INTERVAL 14 DAY AS regular
      FROM (
        SELECT day, browsed, bought, last_shopped,
               min(member_since) OVER (PARTITION BY person) AS first_seen
        FROM (
          SELECT person_id AS person,
                 if(${shopped}, toString(toDate(toTimeZone(timestamp, '${zone}'))), NULL) AS day,
                 max(${recent} AND ${BROWSED}) AS browsed,
                 max(${recent} AND ${BOUGHT}) AS bought,
                 maxIf(timestamp, ${shopped}) AS last_shopped,
                 minIf(timestamp, ${MEMBER}) AS member_since
          FROM events
          WHERE ${shopped} OR ${MEMBER}
          GROUP BY person, day
        ) AS person_days
      ) AS with_first_seen
      WHERE (browsed OR bought) AND first_seen IS NOT NULL
    ) AS shoppers
    GROUP BY day ORDER BY day
    LIMIT 10000
  `;
};

export const onePassCurrentWishlists = () => `
    SELECT count() AS wishlists,
           sum(books) AS books,
           countIf(first_saved >= now() - INTERVAL 7 DAY) AS new_wishlists,
           countIf(shared) AS shared_wishlists,
           countIf(tags NOT IN ('', '[]')) AS tagged
    FROM (
      SELECT distinct_id, min(timestamp) AS first_saved, max(timestamp) AS last_saved,
             ifNull(argMax(toFloat(properties.books), timestamp), 0) AS books,
             ifNull(argMax(toString(properties.shared), timestamp) = 'true', false) AS shared,
             ifNull(argMax(toString(properties.tags), timestamp), '') AS tags
      FROM events
      WHERE event = 'wishlist saved'
      GROUP BY distinct_id
    ) AS latest
    WHERE last_saved >= now() - INTERVAL 7 DAY
    LIMIT 1
  `;

export const onePassWishlistTags = () => `
    SELECT replaceAll(arrayJoin(JSONExtractArrayRaw(tags)), '"', '') AS tag, count() AS wishlists
    FROM (SELECT distinct_id,
                 ifNull(argMax(toString(properties.tags), timestamp), '[]') AS tags
          FROM events
          WHERE event = 'wishlist saved' AND timestamp >= now() - INTERVAL 7 DAY
          GROUP BY distinct_id) AS latest
    GROUP BY tag ORDER BY wishlists DESC
    LIMIT 15
  `;
