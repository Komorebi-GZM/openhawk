import { Effect } from "effect";

import { isJsonRecord } from "../lib/json.ts";
import type { Check } from "./drf.ts";
import { fieldError } from "./drf.ts";

type Masking = Readonly<Record<string, unknown>>;

const WEB_KEYS = ["maskAllInputs", "maskTextSelector", "blockSelector"];
const MOBILE_KEYS = ["maskAllText", "maskAllImages"];
const KEYS = [...WEB_KEYS, "mobile"];

const MASK_MOBILE = { maskAllText: true, maskAllImages: true };
const MASK_EVERYTHING: Masking = {
  maskAllInputs: true,
  maskTextSelector: "*",
  blockSelector: "*",
  mobile: MASK_MOBILE,
};

const onlyHas = (value: Masking, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

const mobileProblem = (mobile: unknown): string | undefined => {
  if (!isJsonRecord(mobile)) {
    return "mobile must be a dictionary.";
  }
  if (!onlyHas(mobile, MOBILE_KEYS)) {
    return `mobile must only contain known keys: ${MOBILE_KEYS.join(", ")}.`;
  }
  const wrong = MOBILE_KEYS.find(
    (key) => Object.hasOwn(mobile, key) && typeof mobile[key] !== "boolean",
  );
  return wrong === undefined ? undefined : `mobile.${wrong} must be a boolean.`;
};

const maskingProblem = (value: unknown): string | undefined => {
  if (!isJsonRecord(value)) {
    return "Must provide a dictionary or None.";
  }
  if (!onlyHas(value, KEYS)) {
    return `Must provide a dictionary with only known keys: ${KEYS.join(", ")}.`;
  }
  const { maskAllInputs, maskTextSelector, blockSelector, mobile } = value;
  if (maskAllInputs !== undefined && typeof maskAllInputs !== "boolean") {
    return "maskAllInputs must be a boolean.";
  }
  if (maskTextSelector !== undefined && typeof maskTextSelector !== "string") {
    return "maskTextSelector must be a string.";
  }
  if (blockSelector !== undefined && typeof blockSelector !== "string") {
    return "blockSelector must be a string.";
  }
  return mobile === undefined ? undefined : mobileProblem(mobile);
};

export const recordingMasking: Check = (attr, value) => {
  const problem = value === null ? undefined : maskingProblem(value);
  return problem === undefined
    ? Effect.succeed(value)
    : Effect.fail(fieldError(attr, "invalid", problem));
};

const readable = (
  value: Masking,
  strictest: Masking,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(value).map(([key, each]) => {
      const strict = strictest[key];
      const usable =
        strict === undefined ||
        (each !== null && typeof each === typeof strict);
      return [key, usable ? each : strict];
    }),
  );

export const storedMasking = (stored: unknown): Masking => {
  if (stored === undefined || stored === null) {
    return {};
  }
  if (!isJsonRecord(stored)) {
    return MASK_EVERYTHING;
  }
  const masking = readable(stored, MASK_EVERYTHING);
  const { mobile } = masking;
  return mobile === undefined
    ? masking
    : {
        ...masking,
        mobile: isJsonRecord(mobile)
          ? readable(
              Object.fromEntries(
                MOBILE_KEYS.flatMap((key) =>
                  Object.hasOwn(mobile, key) ? [[key, mobile[key]]] : [],
                ),
              ),
              MASK_MOBILE,
            )
          : MASK_MOBILE,
      };
};

export const mergedMasking = (stored: unknown, sent: unknown): unknown => {
  if (!isJsonRecord(sent)) {
    return sent;
  }
  const before = storedMasking(stored);
  const mobileOnly =
    Object.hasOwn(sent, "mobile") &&
    !WEB_KEYS.some((key) => Object.hasOwn(sent, key));
  const { mobile: _mobile, ...web } = mobileOnly ? before : sent;
  const mobile = {
    ...(isJsonRecord(before["mobile"]) ? before["mobile"] : {}),
    ...(isJsonRecord(sent["mobile"]) ? sent["mobile"] : {}),
  };
  return Object.keys(mobile).length === 0 ? web : { ...web, mobile };
};
