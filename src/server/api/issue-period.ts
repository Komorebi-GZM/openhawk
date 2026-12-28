import { Effect } from "effect";

import { invalidInput } from "./errors.ts";
import { momentOf, startOf } from "./relative-dates.ts";

const DAY_MS = 86_400_000;
const DEFAULT_FROM = "-7d";
const ALL_TIME_DAYS = 365 * 4;

export interface DateRange {
  readonly date_from?: string;
  readonly date_to?: string | null;
}

export const isDefaultRange = (range: DateRange | undefined) =>
  (range?.date_from ?? DEFAULT_FROM) === DEFAULT_FROM &&
  (range?.date_to ?? null) === null;

export interface Period {
  readonly lower: string;
  readonly upper: string;
}

const resolved = (
  range: DateRange | undefined,
  now: number,
  timezone: string,
  end: Parameters<typeof momentOf>[2],
) =>
  Effect.gen(function* resolvePeriod() {
    if (range?.date_to === "all") {
      return yield* invalidInput("Invalid date range.", "dateRange");
    }
    const upper = yield* momentOf("date_to", range?.date_to ?? "", end);
    const from = range?.date_from ?? DEFAULT_FROM;
    const period: Period = {
      lower:
        from === "all"
          ? new Date(now - ALL_TIME_DAYS * DAY_MS).toISOString()
          : yield* startOf("date_from", from, { now, timezone }),
      upper,
    };
    return period;
  });

export const periodOf = (
  range: DateRange | undefined,
  now: number,
  timezone: string,
) => resolved(range, now, timezone, { now, timezone: "UTC", forward: true });

export const sampledPeriodOf = (
  range: DateRange | undefined,
  now: number,
  timezone: string,
) => resolved(range, now, timezone, { now, timezone });
