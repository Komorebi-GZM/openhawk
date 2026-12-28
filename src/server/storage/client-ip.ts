import type { IngestEvent } from "../ingest/envelope.ts";
import type { GeoIp } from "../ingest/origin.ts";
import { canonicalIp, GEOIP_KEYS, unmapped } from "../ingest/origin.ts";
import { record } from "./values.ts";

type Properties = Readonly<Record<string, unknown>>;

const truthy = (value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  value !== false &&
  value !== "" &&
  value !== 0;

const prefixed = (
  prefix: string,
  geo: GeoIp,
): Record<string, string | number | null> =>
  Object.fromEntries(
    GEOIP_KEYS.map((key) => [`${prefix}${key}`, geo[key] ?? null]),
  );

const located = (prefix: string, geo: GeoIp): Properties =>
  Object.fromEntries(
    Object.entries(geo).map(([key, value]) => [`${prefix}${key}`, value]),
  );

const updatesPerson = (event: IngestEvent, properties: Properties): boolean =>
  properties["$process_person_profile"] !== false &&
  event.event !== "$groupidentify";

const withGeoIp = (
  event: IngestEvent,
  properties: Properties,
  geo: GeoIp,
): Properties => {
  const onEvent = { ...properties, ...located("$geoip_", geo) };
  if (!updatesPerson(event, properties)) {
    return onEvent;
  }
  return {
    ...onEvent,
    $set: { ...record(properties["$set"]), ...prefixed("$geoip_", geo) },
    $set_once: {
      ...record(properties["$set_once"]),
      ...prefixed("$initial_geoip_", geo),
    },
  };
};

const withIp = (event: IngestEvent, anonymize: boolean): IngestEvent => {
  const { origin } = event;
  if (origin === undefined && !anonymize) {
    return event;
  }
  const filled =
    origin !== undefined && !truthy(event.properties["$ip"])
      ? { ...event.properties, $ip: origin.ip }
      : event.properties;
  const geo = origin?.geo;
  const geolocate =
    origin !== undefined &&
    geo !== undefined &&
    typeof filled["$ip"] === "string" &&
    unmapped(canonicalIp(filled["$ip"]) ?? "") === unmapped(origin.ip) &&
    !truthy(filled["$geoip_disable"]);
  const placed = geolocate ? withGeoIp(event, filled, geo) : filled;
  if (anonymize) {
    const { $ip: _ip, ...properties } = placed;
    return { ...event, properties };
  }
  return { ...event, properties: placed };
};

export const withClientIp = (
  events: readonly IngestEvent[],
  anonymizing: ReadonlySet<string>,
): readonly IngestEvent[] =>
  events.map((event) => withIp(event, anonymizing.has(event.token)));
