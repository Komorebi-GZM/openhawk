import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { keepsUtc } from "./clock.ts";
import type { Clock } from "./clock.ts";

/** Moves a UTC time to the clock. The clock's changes compare as text, so the column must be ISO text. */
export const onClock = (time: SQL, clock: Clock): SQL => {
  if (keepsUtc(clock)) {
    return time;
  }
  let seconds = sql`${clock.seconds}`;
  for (const change of clock.changes) {
    seconds = sql`case when ${time} >= ${change.at} then ${change.seconds} else ${seconds} end`;
  }
  return sql`datetime(${time}, (${seconds}) || ' seconds')`;
};
