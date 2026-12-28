const PREFIX = "d:";

export const distinctIdKey = (distinctId: string): string =>
  `${PREFIX}${distinctId}`;

export const distinctIdOfKey = (key: string): string | undefined =>
  key.startsWith(PREFIX) ? key.slice(PREFIX.length) : undefined;

export const DISTINCT_ID_KEY_SQL = `concat('${PREFIX}', distinct_id)`;
