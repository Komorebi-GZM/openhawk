import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";

import { checkCapture } from "./capture-check.ts";
import { normalize, querySentAt } from "./envelope.ts";

export const now = new Date("2026-12-07T12:00:00.000Z");

export const parse = (payload: unknown, query = "") =>
  checkCapture(payload).pipe(
    Effect.flatMap((checked) =>
      normalize(checked, now, querySentAt(new URLSearchParams(query))),
    ),
    Effect.provide(SecureRandom.layerWebCrypto),
  );

export const SEVEN_HOURS_MS = 7 * 60 * 60 * 1000;
export const fastClock = now.getTime() + SEVEN_HOURS_MS;

export const fastPageview = {
  event: "$pageview",
  properties: { token: "phc_a", distinct_id: "u" },
  timestamp: new Date(fastClock - 1000).toISOString(),
};
