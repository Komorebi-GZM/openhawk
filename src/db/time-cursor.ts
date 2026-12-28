import { sql } from "drizzle-orm";

import { isoAt } from "../server/lib/time.ts";

const FIRST_MS = Date.parse("0000-01-01T00:00:00.000Z");
const LAST_MS = Date.parse("9999-12-31T23:59:59.999Z");

export const timeCursor = (millis: number, key: string) => {
  const at = Math.min(Math.max(Math.ceil(millis), FIRST_MS), LAST_MS);
  return sql`(${isoAt(at)}, ${at === millis ? key : ""})`;
};
