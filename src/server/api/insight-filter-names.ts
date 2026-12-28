const SUPPORTED = [
  "created_by",
  "created_date_from",
  "created_date_to",
  "dashboards",
  "date_from",
  "date_to",
  "favorited",
  "format",
  "order",
  "saved",
  "search",
  "short_id",
  "tags",
  "user",
] as const;

export const UNSUPPORTED_FILTERS = [
  "display",
  "events",
  "exclude_bi",
  "feature_flag",
  "insight",
  "last_viewed_date_from",
  "last_viewed_date_to",
  "properties",
] as const;

export const INSIGHT_FILTERS = [...SUPPORTED, ...UNSUPPORTED_FILTERS] as const;
