import {
  offsetAt,
  transitionsBetween,
} from "../server/hawkql/compile/timezone.ts";
import { MAX_FUTURE_MS } from "../server/ingest/envelope.ts";

const DAY_MS = 86_400_000;

interface ClockChange {
  readonly at: string;
  readonly seconds: number;
}

export interface Clock {
  readonly seconds: number;
  readonly changes: readonly ClockChange[];
}

export const UTC_CLOCK: Clock = { seconds: 0, changes: [] };

export const keepsUtc = ({ seconds, changes }: Clock): boolean =>
  seconds === 0 && changes.length === 0;

const microsOf = (at: number) => BigInt(at) * 1000n;

export const clockOf = (zone: string, since: number, now: number): Clock => {
  const from = microsOf(Math.floor(since / DAY_MS) * DAY_MS);
  const to = microsOf(Math.ceil((now + MAX_FUTURE_MS) / DAY_MS) * DAY_MS);
  return {
    seconds: offsetAt(zone, from),
    changes: transitionsBetween(zone, from, to).map(({ at, after }) => ({
      at: new Date(Number(at / 1000n)).toISOString(),
      seconds: after,
    })),
  };
};
