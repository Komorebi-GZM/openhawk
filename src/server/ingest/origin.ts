import { Option, Schema } from "effect";
import type { HttpServerRequest } from "effect/http";

import { matches } from "../lib/ids.ts";

export const GEOIP_KEYS = [
  "city_name",
  "city_confidence",
  "subdivision_2_name",
  "subdivision_2_code",
  "subdivision_1_name",
  "subdivision_1_code",
  "country_name",
  "country_code",
  "continent_name",
  "continent_code",
  "postal_code",
  "latitude",
  "longitude",
  "accuracy_radius",
  "time_zone",
] as const;

type GeoIpKey = (typeof GEOIP_KEYS)[number];

export type GeoIp = Partial<Readonly<Record<GeoIpKey, string | number>>>;

export interface Origin {
  readonly ip: string;
  readonly geo?: GeoIp;
}

const CONTINENTS: Readonly<Record<string, string>> = {
  AF: "Africa",
  AN: "Antarctica",
  AS: "Asia",
  EU: "Europe",
  NA: "North America",
  OC: "Oceania",
  SA: "South America",
};

const isCountryCode = matches(
  Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
);

// https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-ipcountry
const NOT_A_COUNTRY = new Set(["XX", "T1"]);

// https://dev.maxmind.com/geoip/docs/databases/city-and-country/
const GEOLITE_COUNTRY_NAMES: Readonly<Record<string, string>> = {
  AG: "Antigua and Barbuda",
  BA: "Bosnia and Herzegovina",
  BL: "Saint Barthélemy",
  BQ: "Bonaire, Sint Eustatius and Saba",
  CD: "Congo (DRC)",
  CG: "Congo Republic",
  CI: "Ivory Coast",
  CV: "Cabo Verde",
  FM: "Federated States of Micronesia",
  GS: "South Georgia and the South Sandwich Islands",
  HK: "Hong Kong",
  HM: "Heard and McDonald Islands",
  KN: "Saint Kitts and Nevis",
  LC: "Saint Lucia",
  MF: "Saint Martin",
  MM: "Myanmar",
  MO: "Macao",
  NL: "The Netherlands",
  PM: "Saint Pierre and Miquelon",
  PS: "Palestine",
  SJ: "Svalbard and Jan Mayen",
  ST: "São Tomé and Príncipe",
  TC: "Turks and Caicos Islands",
  TT: "Trinidad and Tobago",
  UM: "United States Minor Outlying Islands",
  VC: "Saint Vincent and the Grenadines",
  WF: "Wallis and Futuna",
};

const countryNames = new Intl.DisplayNames(["en"], {
  type: "region",
  fallback: "none",
});

const CfField = Schema.optional(Schema.NullishOr(Schema.String));

const CfFields = Schema.Struct({
  city: CfField,
  country: CfField,
  continent: CfField,
  latitude: CfField,
  longitude: CfField,
  timezone: CfField,
  region: CfField,
  regionCode: CfField,
  postalCode: CfField,
});
type CfLocation = typeof CfFields.Type;

const decodeCf = Schema.decodeUnknownOption(Schema.Struct({ cf: CfFields }));

const coordinate = (value: string | null | undefined): number | undefined => {
  const parsed = Number(value ?? "");
  return (value ?? "").trim() === "" || !Number.isFinite(parsed)
    ? undefined
    : parsed;
};

const nonEmpty = (value: string | null | undefined): string | undefined =>
  value === undefined || value === null || value === "" ? undefined : value;

const country = (code: string | null | undefined): GeoIp => {
  if (
    code === undefined ||
    code === null ||
    !isCountryCode(code) ||
    NOT_A_COUNTRY.has(code)
  ) {
    return {};
  }
  const name = GEOLITE_COUNTRY_NAMES[code] ?? countryNames.of(code);
  return name === undefined
    ? { country_code: code }
    : { country_code: code, country_name: name };
};

const continent = (code: string | null | undefined): GeoIp => {
  const name =
    code === undefined || code === null ? undefined : CONTINENTS[code];
  return code === undefined || code === null || name === undefined
    ? {}
    : { continent_code: code, continent_name: name };
};

const geoOf = (cf: CfLocation): GeoIp | undefined => {
  const candidates: Record<string, string | number | undefined> = {
    city_name: nonEmpty(cf.city),
    ...country(cf.country),
    ...continent(cf.continent),
    latitude: coordinate(cf.latitude),
    longitude: coordinate(cf.longitude),
    time_zone: nonEmpty(cf.timezone),
    subdivision_1_name: nonEmpty(cf.region),
    subdivision_1_code: nonEmpty(cf.regionCode),
    postal_code: nonEmpty(cf.postalCode),
  };
  const geo: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(candidates)) {
    if (value !== undefined) {
      geo[key] = value;
    }
  }
  return Object.keys(geo).length > 0 ? geo : undefined;
};

const IPV4 =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/u;
const MAPPED_IPV4 = /^::ffff:(?<high>[\da-f]{1,4}):(?<low>[\da-f]{1,4})$/u;
const BYTE = 256;

const dotted = (high: string, low: string): string =>
  [Number.parseInt(high, 16), Number.parseInt(low, 16)]
    .flatMap((group) => [Math.floor(group / BYTE), group % BYTE])
    .join(".");

const ipv6 = (value: string): string | undefined => {
  if (!value.includes(":") || /[^\da-fA-F:.]/u.test(value)) {
    return undefined;
  }
  const host = URL.parse(`http://[${value}]/`)?.hostname.slice(1, -1);
  const mapped =
    host === undefined ? undefined : MAPPED_IPV4.exec(host)?.groups;
  return mapped?.["high"] === undefined || mapped["low"] === undefined
    ? host
    : `::ffff:${dotted(mapped["high"], mapped["low"])}`;
};

export const canonicalIp = (value: string): string | undefined => {
  const trimmed = value.trim();
  return IPV4.test(trimmed) ? trimmed : ipv6(trimmed);
};

const MAPPED_PREFIX = "::ffff:";

export const unmapped = (ip: string): string =>
  ip.startsWith(MAPPED_PREFIX) && ip.includes(".")
    ? ip.slice(MAPPED_PREFIX.length)
    : ip;

const PRIVATE_IPV4 =
  /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/u;
const PRIVATE_IPV6 = /^(?:::1?$|f[cd][\da-f]{2}:|fe[89ab][\da-f]:)/u;

const isPrivate = (ip: string): boolean => {
  const address = unmapped(ip);
  return address.includes(":")
    ? PRIVATE_IPV6.test(address)
    : PRIVATE_IPV4.test(address);
};

// https://docs.rs/axum-client-ip/0.6.0/src/axum_client_ip/rudimental.rs.html
const VISIBLE_ASCII = /^[\t -~]*$/u;

const forwardedIp = (header: string | undefined): string | undefined => {
  if (header === undefined || !VISIBLE_ASCII.test(header)) {
    return undefined;
  }
  for (const entry of header.split(",")) {
    const ip = canonicalIp(entry);
    if (ip !== undefined) {
      return ip;
    }
  }
  return undefined;
};

export const originOf = (
  request: HttpServerRequest.HttpServerRequest,
): Origin | undefined => {
  const connecting = canonicalIp(request.headers["cf-connecting-ip"] ?? "");
  const forwarded = forwardedIp(request.headers["x-forwarded-for"]);
  const ip = forwarded ?? connecting;
  if (ip === undefined) {
    return undefined;
  }
  const proxied = ip !== connecting;
  if (proxied && isPrivate(ip)) {
    return { ip };
  }
  const geo = Option.flatMapNullishOr(decodeCf(request.source), ({ cf }) =>
    geoOf(proxied ? { country: cf.country, continent: cf.continent } : cf),
  );
  return Option.isSome(geo) ? { ip, geo: geo.value } : { ip };
};
