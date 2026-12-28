export const cleanText = (value: string): string =>
  value.includes("\0") || !value.isWellFormed()
    ? value.toWellFormed().replaceAll("\0", "\uFFFD")
    : value;

export const cleanOptionalText = (value?: string): string | undefined =>
  value === undefined ? undefined : cleanText(value);

// Object.fromEntries keeps a "__proto__" key as an own property.
const cleanJson = (value: unknown): unknown => {
  if (typeof value === "string") {
    return cleanText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => cleanJson(item));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        cleanText(key),
        cleanJson(item),
      ]),
    );
  }
  return value;
};

export const cleanProperties = (
  record: Readonly<Record<string, unknown>>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(record).map(([key, item]) => [
      cleanText(key),
      cleanJson(item),
    ]),
  );
