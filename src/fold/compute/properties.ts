import { Equal } from "effect";

import { jsonBytes } from "../../server/lib/bytes.ts";
import type { Props, PropertyOps } from "../page.ts";
import { EMPTY_JSONB_BYTES, memberBytes } from "./jsonb-size.ts";

export const MOST_GROUP_BYTES = 1_048_576;
export const MOST_PERSON_BYTES = 655_360;
// https://developers.cloudflare.com/d1/platform/limits/
const MAX_TEXT_BYTES = 1_990_000;

const MINOR_KEYS = new Set([
  "$current_url",
  "$pathname",
  "$referring_domain",
  "$referrer",
  "$screen_height",
  "$screen_width",
  "$viewport_height",
  "$viewport_width",
  "$browser",
  "$browser_version",
  "$device_type",
  "$raw_user_agent",
  "$os",
  "$os_name",
  "$os_version",
  "$geoip_postal_code",
  "$geoip_time_zone",
  "$geoip_latitude",
  "$geoip_longitude",
  "$geoip_accuracy_radius",
  "$geoip_subdivision_1_code",
  "$geoip_subdivision_1_name",
  "$geoip_subdivision_2_code",
  "$geoip_subdivision_2_name",
  "$geoip_subdivision_3_code",
  "$geoip_subdivision_3_name",
  "$geoip_city_confidence",
  "$geoip_country_confidence",
  "$geoip_postal_code_confidence",
  "$geoip_subdivision_1_confidence",
  "$geoip_subdivision_2_confidence",
]);

export type PropertyEdit = PropertyOps & { readonly skipMinor?: boolean };

interface Sizes {
  readonly jsonb: number;
  readonly text: number;
}

const measured = new WeakMap<Props, Sizes>();

const withMember = (
  { jsonb, text }: Sizes,
  key: string,
  value: unknown,
  times: 1 | -1,
): Sizes => ({
  jsonb: jsonb + times * memberBytes(key, value),
  text: text + times * (jsonBytes(key) + jsonBytes(value) + 2),
});

const sizesOf = (props: Props): Sizes => {
  const known = measured.get(props);
  if (known !== undefined) {
    return known;
  }
  let jsonb = EMPTY_JSONB_BYTES;
  for (const [key, value] of Object.entries(props)) {
    jsonb += memberBytes(key, value);
  }
  const sizes = { jsonb, text: jsonBytes(props) };
  measured.set(props, sizes);
  return sizes;
};

const within = ({ jsonb, text }: Sizes, most: number) =>
  jsonb <= most && text <= MAX_TEXT_BYTES;

const fits = (props: Props): boolean =>
  within(sizesOf(props), MOST_PERSON_BYTES);

const REMOVED = Symbol("removed");

export const applyOps = (
  props: Props,
  edits: readonly (PropertyEdit | null | undefined)[],
  most: number,
): Props => {
  let sizes = sizesOf(props);
  if (!within(sizes, most)) {
    return props;
  }
  const changed = new Map<string, unknown>();
  const valueOf = (key: string) => {
    if (changed.has(key)) {
      return changed.get(key);
    }
    return Object.hasOwn(props, key) ? props[key] : REMOVED;
  };
  for (const ops of edits) {
    if (ops === null || ops === undefined) {
      continue;
    }
    const step = new Map<string, unknown>(
      Object.entries(ops.set_once).filter(([key]) => valueOf(key) === REMOVED),
    );
    for (const [key, value] of Object.entries(ops.set)) {
      step.set(key, value);
    }
    for (const key of ops.unset) {
      if (valueOf(key) !== REMOVED) {
        step.set(key, REMOVED);
      }
    }
    const worth = [...step].some(([key, value]) => {
      const before = valueOf(key);
      return (
        value === REMOVED ||
        (before === REMOVED && Object.hasOwn(ops.set, key)) ||
        (!MINOR_KEYS.has(key) && !Equal.equals(before, value))
      );
    });
    if (ops.skipMinor === true && !worth) {
      continue;
    }
    let next = sizes;
    for (const [key, value] of step) {
      const before = valueOf(key);
      if (before !== REMOVED) {
        next = withMember(next, key, before, -1);
      }
      if (value !== REMOVED) {
        next = withMember(next, key, value, 1);
      }
    }
    if (within(next, most)) {
      for (const [key, value] of step) {
        changed.set(key, value);
      }
      sizes = next;
    }
  }
  if (changed.size === 0) {
    return props;
  }
  const candidate = { ...props, ...Object.fromEntries(changed) };
  for (const [key, value] of changed) {
    if (value === REMOVED) {
      Reflect.deleteProperty(candidate, key);
    }
  }
  measured.set(candidate, sizes);
  return candidate;
};

export const mergeUnder = (target: Props, incoming: Props): Props =>
  fits(incoming)
    ? applyOps(
        target,
        [{ set: {}, set_once: incoming, unset: [] }],
        MOST_PERSON_BYTES,
      )
    : target;

export const mergeOver = (target: Props, incoming: Props): Props =>
  fits(incoming)
    ? applyOps(
        target,
        [{ set: incoming, set_once: {}, unset: [] }],
        MOST_PERSON_BYTES,
      )
    : target;

export const withKey = (
  props: Props,
  key: string,
  value: unknown,
  fallback: Props,
): Props => {
  const candidate = { ...props, [key]: value };
  return fits(candidate) ? candidate : fallback;
};
