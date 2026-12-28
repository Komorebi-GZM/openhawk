import { Effect, Predicate, Schema } from "effect";

import type { Check } from "./drf.ts";
import { fieldError, notADictionary, text } from "./drf.ts";

const UTM_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
] as const;

const UtmValue = Schema.String.check(Schema.isMaxLength(500));

export const EmailUtmParams = Schema.Struct({
  utm_source: Schema.optionalKey(UtmValue),
  utm_medium: Schema.optionalKey(UtmValue),
  utm_campaign: Schema.optionalKey(UtmValue),
  utm_content: Schema.optionalKey(UtmValue),
});

const UTM_KEY_SET: ReadonlySet<string> = new Set(UTM_KEYS);

const isUtmKey = (key: string) => UTM_KEY_SET.has(key);

const utmValue = text({ max: 500, blank: true });

export const emailUtmParams: Check = (attr, value) =>
  Effect.gen(function* checkUtm() {
    if (value === null) {
      return yield* fieldError(attr, "null", "This field may not be null.");
    }
    if (!Predicate.isObject(value) || Array.isArray(value)) {
      return yield* notADictionary(`${attr}__non_field_errors`, value);
    }
    const unknown = Object.keys(value)
      .filter((key) => !isUtmKey(key))
      .toSorted();
    if (unknown.length > 0) {
      return yield* fieldError(
        attr,
        "invalid",
        `Unknown UTM parameters: ${unknown.join(", ")}.`,
      );
    }
    const checked: Record<string, unknown> = {};
    for (const key of UTM_KEYS) {
      if (Object.hasOwn(value, key)) {
        const given = yield* utmValue(`${attr}__${key}`, value[key]);
        if (typeof given === "string" && given !== "") {
          checked[key] = given;
        }
      }
    }
    return checked;
  });
