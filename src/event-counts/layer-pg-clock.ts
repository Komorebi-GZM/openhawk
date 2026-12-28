import type { Statement } from "effect/sql";

import type { Sql } from "../db/pg.ts";
import { keepsUtc } from "./clock.ts";
import type { Clock } from "./clock.ts";

export const onClock = (
  sql: Sql,
  time: Statement.Fragment,
  clock: Clock,
): Statement.Fragment => {
  if (keepsUtc(clock)) {
    return time;
  }
  let seconds: Statement.Fragment = sql`${clock.seconds}::int`;
  for (const change of clock.changes) {
    seconds = sql`case when ${time} >= ${change.at}::timestamptz then ${change.seconds}::int else ${seconds} end`;
  }
  return sql`${time} + make_interval(secs => ${seconds})`;
};
