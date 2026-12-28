const UPPERCASE = new Set(["id", "ip", "os", "url", "utm", "uuid"]);

export const propertyLabel = (key: string): string => {
  if (!key.startsWith("$")) {
    return key;
  }
  const words = key
    .slice(1)
    .replace(/^(?<initial>initial_)?geoip_/u, "$<initial>")
    .split("_")
    .filter((word) => word !== "")
    .map((word) => (UPPERCASE.has(word) ? word.toUpperCase() : word));
  const label = words.join(" ");
  return label === "" ? key : label.charAt(0).toUpperCase() + label.slice(1);
};

type Properties = Readonly<Record<string, unknown>>;

const textOf = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const joined = (
  properties: Properties,
  keys: readonly string[],
  separator: string,
): string =>
  keys
    .map((key) => textOf(properties[key]))
    .filter((value) => value !== "")
    .join(separator);

export const placeOf = (properties: Properties): string =>
  joined(properties, ["$geoip_city_name", "$geoip_country_name"], ", ");

export const deviceOf = (properties: Properties): string =>
  joined(properties, ["$browser", "$os"], " on ");
