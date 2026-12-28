import { Effect, Option, Schema } from "effect";

import { sqlString } from "../../cloud/lake/lake-sql.ts";
import { readEvents } from "../storage/basin-reader.ts";
import { EventQuery } from "../storage/event-query.ts";
import { eventTime, exceptionsIn, incompleteEvents } from "./basin-events.ts";
import type { Period } from "./issue-period.ts";
import { oneOf, property } from "./issue-search-conditions.ts";
import { Timestamp } from "./row-schemas.ts";

export const GROUPS_PER_READ = 10_000;

export interface Impact {
  readonly occurrences: number;
  readonly users: number;
  readonly sessions: number;
  readonly lastSeen: typeof Timestamp.Type;
}

const count = (value: unknown) =>
  /^\d+$/u.test(String(value))
    ? Effect.succeed(Number(value))
    : Effect.fail(incompleteEvents());

const moment = (value: unknown) => {
  const time = eventTime(value);
  return time === null
    ? Effect.fail(incompleteEvents())
    : Schema.decodeEffect(Timestamp)(`${time}Z`).pipe(
        Effect.mapError(incompleteEvents),
      );
};

const decodeStrings = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const innermost = (list: unknown): string | null =>
  Option.match(decodeStrings(list), {
    onNone: () => null,
    onSome: (names) => names.at(-1) ?? null,
  });

const LATEST = ["library", "sources"] as const;

const impactSql = (events: string, latest: readonly string[] = []) =>
  `SELECT fingerprint, sum(seen) AS occurrences,
 count(CASE WHEN user_row = 1 THEN person_key END) AS users,
 count(CASE WHEN session_row = 1 THEN session_id END) AS sessions,
 max(last_seen) AS last_seen${latest.map((column) => `, max(${column}) AS ${column}`).join("")}
 FROM (
 SELECT pairs.*,
 row_number() OVER (PARTITION BY fingerprint, person_key ORDER BY session_id) AS user_row,
 row_number() OVER (PARTITION BY fingerprint, session_id ORDER BY person_key) AS session_row
 FROM (
 SELECT fingerprint, person_key, session_id, count(*) AS seen, max(timestamp) AS last_seen${latest.map((column) => `, max(CASE WHEN pos = 1 THEN ${column} END) AS ${column}`).join("")}
 FROM ${events} GROUP BY fingerprint, person_key, session_id
 ) AS pairs
 ) AS counted GROUP BY fingerprint`;

const impactOf = (row: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* readImpact() {
    const impact: Impact = {
      occurrences: yield* count(row["occurrences"]),
      users: yield* count(row["users"]),
      sessions: yield* count(row["sessions"]),
      lastSeen: yield* moment(row["last_seen"]),
    };
    return impact;
  });

export const impactsAfter = (
  projectId: number,
  period: Period,
  where: readonly string[],
  after?: string,
) =>
  Effect.gen(function* readImpacts() {
    const { rows } = yield* readEvents(
      projectId,
      `${impactSql(
        `events WHERE ${[
          exceptionsIn(period),
          ...where,
          ...(after === undefined ? [] : [`fingerprint > ${sqlString(after)}`]),
        ].join("\n AND ")}`,
      )} ORDER BY fingerprint LIMIT ${GROUPS_PER_READ}`,
      { range: period },
    );
    const impacts = new Map<string, Impact>();
    for (const row of rows) {
      if (typeof row["fingerprint"] !== "string") {
        return yield* incompleteEvents();
      }
      impacts.set(row["fingerprint"], yield* impactOf(row));
    }
    return impacts;
  });

export const shownImpacts = (
  projectId: number,
  period: Period,
  where: readonly string[],
  fingerprints: readonly string[],
) =>
  Effect.gen(function* readShownImpacts() {
    const { engine } = yield* EventQuery;
    const { rows } = yield* readEvents(
      projectId,
      `${impactSql(
        `(
 SELECT fingerprint, person_key, session_id, timestamp,
 ${property(engine, "$lib")} AS library,
 ${property(engine, "$exception_sources")} AS sources,
 row_number() OVER (PARTITION BY fingerprint ORDER BY timestamp DESC, uuid) AS pos
 FROM events WHERE ${[exceptionsIn(period), ...where, oneOf("fingerprint", fingerprints)].join(" AND ")}
 ) AS found`,
        LATEST,
      )} LIMIT ${GROUPS_PER_READ}`,
      { range: period },
    );
    const shown = yield* Effect.forEach(rows, (row) =>
      Effect.map(
        impactOf(row),
        (impact) =>
          [
            String(row["fingerprint"]),
            {
              ...impact,
              library:
                typeof row["library"] === "string" ? row["library"] : null,
              source: innermost(row["sources"]),
            },
          ] as const,
      ),
    );
    return new Map(shown);
  });
