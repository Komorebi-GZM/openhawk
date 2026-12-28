import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  mergedMasking,
  recordingMasking,
  storedMasking,
} from "./recording-masking.ts";

const MOBILE = { maskAllText: true, maskAllImages: false };
const WEB = {
  maskAllInputs: false,
  maskTextSelector: ".name",
  blockSelector: ".card",
};

describe("masking settings", () => {
  it.effect.each<{ readonly value: unknown }>([
    { value: null },
    { value: {} },
    { value: WEB },
    { value: { mobile: {} } },
    { value: { ...WEB, mobile: MOBILE } },
  ])("saves what PostHog saves: %j", ({ value }) =>
    Effect.gen(function* test() {
      expect(yield* recordingMasking("masking", value)).toEqual(value);
    }),
  );

  it.effect.each<readonly [unknown, string]>([
    ["all", "Must provide a dictionary or None."],
    [["maskAllInputs"], "Must provide a dictionary or None."],
    [
      { maskAllText: true },
      "Must provide a dictionary with only known keys: maskAllInputs, maskTextSelector, blockSelector, mobile.",
    ],
    [{ maskAllInputs: "true" }, "maskAllInputs must be a boolean."],
    [{ maskAllInputs: null }, "maskAllInputs must be a boolean."],
    [{ maskTextSelector: true }, "maskTextSelector must be a string."],
    [{ blockSelector: [".card"] }, "blockSelector must be a string."],
    [{ mobile: null }, "mobile must be a dictionary."],
    [
      { mobile: { maskAllInputs: true } },
      "mobile must only contain known keys: maskAllText, maskAllImages.",
    ],
    [
      { mobile: { maskAllText: true, maskAllImages: 1 } },
      "mobile.maskAllImages must be a boolean.",
    ],
  ])("refuses what PostHog refuses: %j", ([value, detail]) =>
    Effect.gen(function* test() {
      expect(
        yield* Effect.flip(recordingMasking("masking", value)),
      ).toMatchObject({ status: 400, attr: "masking", detail });
    }),
  );

  it.each([
    [
      "web only keeps mobile",
      { ...WEB, mobile: MOBILE },
      { maskAllInputs: true },
      { maskAllInputs: true, mobile: MOBILE },
    ],
    [
      "nothing at all keeps mobile",
      { ...WEB, mobile: MOBILE },
      {},
      { mobile: MOBILE },
    ],
    [
      "mobile only keeps web and the other mobile key",
      { ...WEB, mobile: MOBILE },
      { mobile: { maskAllImages: true } },
      { ...WEB, mobile: { maskAllText: true, maskAllImages: true } },
    ],
    [
      "an unknown stored mobile key is dropped",
      { mobile: { ...MOBILE, extra: 1 } },
      WEB,
      { ...WEB, mobile: MOBILE },
    ],
    ["an empty mobile is not stored", WEB, { mobile: {} }, WEB],
    ["null clears everything", { ...WEB, mobile: MOBILE }, null, null],
    ["the first save", undefined, { mobile: MOBILE }, { mobile: MOBILE }],
    [
      "web only over unreadable mobile masks all of mobile",
      { mobile: "all" },
      WEB,
      { ...WEB, mobile: { maskAllText: true, maskAllImages: true } },
    ],
  ])("merges like PostHog: %s", (_name, stored, sent, saved) => {
    expect(mergedMasking(stored, sent)).toEqual(saved);
  });

  it.each([
    [undefined, {}],
    [null, {}],
    [
      { ...WEB, mobile: MOBILE },
      { ...WEB, mobile: MOBILE },
    ],
    [{ maskAllInputs: "false" }, { maskAllInputs: true }],
    [
      { maskTextSelector: 1, blockSelector: ".card" },
      { maskTextSelector: "*", blockSelector: ".card" },
    ],
    [
      { mobile: { maskAllText: "yes", maskAllImages: false } },
      { mobile: { maskAllText: true, maskAllImages: false } },
    ],
    [{ mobile: [] }, { mobile: { maskAllText: true, maskAllImages: true } }],
    [{ mobile: null }, { mobile: { maskAllText: true, maskAllImages: true } }],
    [
      { maskAllInputs: null, mobile: { maskAllText: null } },
      { maskAllInputs: true, mobile: { maskAllText: true } },
    ],
  ])("masks more when a stored value can't be read: %j", (stored, sent) => {
    expect(storedMasking(stored)).toEqual(sent);
  });

  it.each([["all"], [[]], [["maskAllInputs"]]])(
    "masks everything when the whole stored value can't be read: %j",
    (stored) => {
      expect(storedMasking(stored)).toEqual({
        maskAllInputs: true,
        maskTextSelector: "*",
        blockSelector: "*",
        mobile: { maskAllText: true, maskAllImages: true },
      });
    },
  );
});
