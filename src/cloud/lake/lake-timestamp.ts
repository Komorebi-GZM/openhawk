const LAKE_TIMESTAMP =
  /^(?<date>\d{4}-\d{2}-\d{2})[T ](?<time>\d{2}:\d{2}:\d{2})(?<fraction>\.\d+)?(?:(?<utc>Z)|(?<sign>[+-])(?<hours>\d{2})(?::?(?<minutes>\d{2}))?)?$/u;

export const normalizeLakeTimestamp = (text: string): string | null => {
  const parts = LAKE_TIMESTAMP.exec(text.trim())?.groups;
  if (parts === undefined) {
    return null;
  }
  const fraction = (parts["fraction"] ?? ".000").slice(0, 4).padEnd(4, "0");
  const zone =
    parts["sign"] === undefined
      ? "Z"
      : `${parts["sign"]}${parts["hours"] ?? ""}:${parts["minutes"] ?? "00"}`;
  const date = new Date(
    `${parts["date"] ?? ""}T${parts["time"] ?? ""}${fraction}${zone}`,
  );
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const FIRST_INSTANT = "1677-09-22T00:00:00.000Z";
const LAST_INSTANT = "2262-04-10T00:00:00.000Z";
const FIRST_MS = Date.parse(FIRST_INSTANT);
const LAST_MS = Date.parse(LAST_INSTANT);

export const lakeTimeMs = (ms: number): number =>
  Math.min(Math.max(ms, FIRST_MS), LAST_MS);

export const lakeInstant = (text: string): string => {
  const ms = Date.parse(text);
  if (ms < FIRST_MS) {
    return FIRST_INSTANT;
  }
  return ms > LAST_MS ? LAST_INSTANT : text;
};
