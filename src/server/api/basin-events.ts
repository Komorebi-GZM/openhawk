import { Effect, Schema } from "effect";

import { sqlString } from "../../cloud/lake/lake-sql.ts";
import {
  lakeInstant,
  normalizeLakeTimestamp,
} from "../../cloud/lake/lake-timestamp.ts";
import type { IssueRecord } from "../../issues/issues.ts";
import { Issues, LISTED_TEXT_CHARS } from "../../issues/issues.ts";
import {
  issueTitle,
  lacksRawPlatform,
  MAX_SENT_TITLE_BYTES,
  missingPlatform,
} from "../errors/exception-properties.ts";
import type { Engine } from "../hawkql/printer.ts";
import { spell } from "../hawkql/printer.ts";
import { readEvents } from "../storage/basin-reader.ts";
import type { ScopeRange } from "../storage/basin-scope.ts";
import { EventQuery } from "../storage/event-query.ts";
import { ApiError } from "./errors.ts";
import { truncatedText } from "./issue-event-fields.ts";
import { Timestamp } from "./row-schemas.ts";

export const incompleteEvents = () =>
  new ApiError({
    status: 503,
    type: "server_error",
    code: "incomplete_events",
    detail: "Basin could not provide a complete event page.",
  });

const decodeProperties = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export const eventProperties = (text: unknown) =>
  decodeProperties(text).pipe(Effect.mapError(incompleteEvents));

export const eventTime = (value: unknown) => {
  if (typeof value !== "string") {
    return null;
  }
  const iso = normalizeLakeTimestamp(value);
  if (iso === null) {
    return null;
  }
  const digits = (
    /\.(?<fraction>\d+)/u.exec(value)?.groups?.["fraction"] ?? ""
  ).padEnd(6, "0");
  return `${iso.slice(0, 19)}.${digits.slice(0, 6)}`;
};

const issueFilter = (fingerprint?: string | readonly string[]) => {
  if (fingerprint === undefined) {
    return "";
  }
  return typeof fingerprint === "string"
    ? `AND fingerprint = ${sqlString(fingerprint)}`
    : `AND fingerprint IN (${fingerprint.map((key) => sqlString(key)).join(",")})`;
};

export const MAX_ISSUE_PROPERTIES = 256 * 1024;

const instant = (time: string) =>
  `CAST(${sqlString(lakeInstant(time))} AS TIMESTAMP)`;

export const exceptionsIn = ({ lower, upper }: ScopeRange) =>
  [
    "event = '$exception' AND fingerprint IS NOT NULL",
    ...(lower === undefined ? [] : [`timestamp >= ${instant(lower)}`]),
    ...(upper === undefined ? [] : [`timestamp <= ${instant(upper)}`]),
  ].join(" AND ");

export const issueQuery = (
  range: ScopeRange,
  fingerprint?: string | readonly string[],
) => `SELECT fingerprint,
 CASE WHEN length(properties) <= ${MAX_ISSUE_PROPERTIES} THEN properties END AS properties,
 occurrences FROM (
 SELECT fingerprint,properties,
 count(*) OVER (PARTITION BY fingerprint) AS occurrences,
 row_number() OVER (PARTITION BY fingerprint ORDER BY received_at,request_index,uuid) AS pos
 FROM events WHERE ${exceptionsIn(range)}
 ${issueFilter(fingerprint)}
 ) AS grouped WHERE pos = 1 LIMIT 10000`;

const LARGE_TITLE = {
  issueName: ["json_string", "$issue_name"],
  issueDescription: ["json_string", "$issue_description"],
  types: ["json_array", "$exception_types"],
  values: ["json_array", "$exception_values"],
} as const;

export const largeTitleQuery = (
  engine: Engine,
  range: ScopeRange,
  fingerprints: readonly string[],
) => {
  const texts = Object.entries(LARGE_TITLE).map(([column, [read, name]]) => {
    const text = spell(engine, read, ["properties", sqlString(name)]);
    return `${read === "json_array" ? `(${text})[1]` : `left(${text}, ${MAX_SENT_TITLE_BYTES + 1})`} AS "${column}"`;
  });
  return `SELECT fingerprint, ${texts.join(", ")} FROM (
 SELECT fingerprint,properties,
 row_number() OVER (PARTITION BY fingerprint ORDER BY received_at,request_index,uuid) AS pos
 FROM events WHERE ${exceptionsIn(range)}
 ${issueFilter(fingerprints)}
 ) AS firsts WHERE pos = 1`;
};

const LargeTitle = Schema.Struct({
  fingerprint: Schema.String,
  issueName: Schema.NullOr(Schema.String),
  issueDescription: Schema.NullOr(Schema.String),
  types: Schema.NullOr(Schema.fromJsonString(Schema.String)),
  values: Schema.NullOr(Schema.fromJsonString(Schema.String)),
});
const decodeLargeTitle = Schema.decodeUnknownEffect(LargeTitle);

const largeTitles = (
  projectId: number,
  fingerprints: readonly string[],
  range: ScopeRange,
) =>
  Effect.gen(function* readLargeTitles() {
    if (fingerprints.length === 0) {
      return new Map<string, ReturnType<typeof issueTitle>>();
    }
    const { engine } = yield* EventQuery;
    const { rows } = yield* readEvents(
      projectId,
      largeTitleQuery(engine, range, fingerprints),
      { range },
    );
    const titles = yield* Effect.forEach(rows, (row) => decodeLargeTitle(row));
    return new Map(
      titles.map((title) => [
        title.fingerprint,
        issueTitle({
          $issue_name: title.issueName,
          $issue_description: title.issueDescription,
          $exception_type: title.types,
          $exception_message: title.values,
        }),
      ]),
    );
  }).pipe(Effect.catchTag("SchemaError", incompleteEvents));

export const issueStats = (
  projectId: number,
  fingerprint: string | readonly string[],
  range: ScopeRange,
) =>
  Effect.gen(function* () {
    const { rows } = yield* readEvents(
      projectId,
      issueQuery(range, fingerprint),
      { range },
    );
    if (rows.length >= 10_000) {
      return yield* incompleteEvents();
    }
    const stats = new Map<
      string,
      {
        occurrences: string;
        name: string | null;
        description: string | null;
      }
    >();
    const large = yield* largeTitles(
      projectId,
      rows.flatMap((row) =>
        row["properties"] === null && typeof row["fingerprint"] === "string"
          ? [row["fingerprint"]]
          : [],
      ),
      range,
    );
    for (const row of rows) {
      if (
        typeof row["fingerprint"] !== "string" ||
        stats.has(row["fingerprint"]) ||
        !/^[1-9]\d*$/u.test(String(row["occurrences"]))
      ) {
        return yield* incompleteEvents();
      }
      const title =
        row["properties"] === null
          ? (large.get(row["fingerprint"]) ?? { name: null, description: null })
          : issueTitle(yield* eventProperties(row["properties"]));
      stats.set(row["fingerprint"], {
        occurrences: String(row["occurrences"]),
        ...title,
      });
    }
    return stats;
  });

export const shortened = <
  Texts extends Pick<IssueRecord, "name" | "description">,
>(
  issue: Texts,
) => ({
  ...issue,
  name: truncatedText(issue.name, LISTED_TEXT_CHARS),
  description: truncatedText(issue.description, LISTED_TEXT_CHARS),
});

export const listedStats = (
  projectId: number,
  fingerprints: readonly string[],
  range: ScopeRange,
): ReturnType<typeof issueStats> =>
  issueStats(projectId, fingerprints, range).pipe(
    Effect.map(
      (stats) =>
        new Map([...stats].map(([key, issue]) => [key, shortened(issue)])),
    ),
    Effect.catchTag("QueryResultTooLarge", (error) => {
      const half = Math.ceil(fingerprints.length / 2);
      return fingerprints.length < 2
        ? Effect.fail(error)
        : Effect.map(
            Effect.forEach(
              [fingerprints.slice(0, half), fingerprints.slice(half)],
              (part) => listedStats(projectId, part, range),
            ),
            (parts) => new Map(parts.flatMap((part) => [...part])),
          );
    }),
  );

interface IssueEventsPage {
  readonly limit: number;
  readonly offset: number;
  readonly ascending?: boolean;
  readonly where?: string;
  readonly before?: { readonly time: string; readonly uuid: string };
  readonly range: ScopeRange;
}

export const findEvents = (
  projectId: number,
  issue: { fingerprint: string; id: string },
  { limit, offset, ascending = false, where, before, range }: IssueEventsPage,
) =>
  Effect.gen(function* () {
    const direction = ascending ? "ASC" : "DESC";
    const { rows } = yield* readEvents(
      projectId,
      `SELECT uuid,event,distinct_id,properties,timestamp,received_at FROM events
 WHERE ${exceptionsIn(range)} AND fingerprint = ${sqlString(issue.fingerprint)}
 ${where === undefined ? "" : `AND ${where}`}
 ${before === undefined ? "" : `AND (timestamp < ${instant(before.time)} OR (timestamp = ${instant(before.time)} AND uuid < ${sqlString(before.uuid)}))`}
 ORDER BY timestamp ${direction}, uuid ${direction} LIMIT ${limit} OFFSET ${offset}`,
      { range },
    );
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const time = eventTime(row["timestamp"]);
        const receivedAt = eventTime(row["received_at"]);
        if (
          time === null ||
          receivedAt === null ||
          typeof row["uuid"] !== "string" ||
          typeof row["distinct_id"] !== "string" ||
          row["event"] !== "$exception"
        ) {
          return yield* incompleteEvents();
        }
        const properties = yield* eventProperties(row["properties"]);
        const timestamp = yield* Schema.decodeEffect(Timestamp)(
          `${time}Z`,
        ).pipe(Effect.mapError(incompleteEvents));
        return {
          uuid: row["uuid"],
          event: row["event"],
          distinctId: row["distinct_id"],
          timestamp,
          receivedAt: `${receivedAt}Z`,
          properties: {
            ...properties,
            $exception_fingerprint: issue.fingerprint,
            $exception_issue_id: issue.id,
          },
        };
      }),
    );
  });

export const pageIssues = (
  projectId: number,
  rows: readonly Readonly<Record<string, unknown>>[],
) =>
  Effect.gen(function* () {
    const keys = new Set<string>();
    for (const row of rows) {
      if (row["event"] === "$exception") {
        const fingerprint = row["fingerprint"];
        if (fingerprint === null) {
          const props = yield* eventProperties(row["properties"]);
          const errors = props["$cymbal_errors"];
          if (
            Array.isArray(errors) &&
            errors.length === 1 &&
            errors[0] === missingPlatform &&
            lacksRawPlatform(props)
          ) {
            continue;
          }
        }
        if (typeof fingerprint !== "string") {
          return yield* incompleteEvents();
        }
        keys.add(fingerprint);
      }
    }
    const issues = new Map<string, string>();
    if (keys.size > 0) {
      for (const issue of yield* (yield* Issues).byFingerprint(projectId, [
        ...keys,
      ])) {
        issues.set(issue.fingerprint, issue.id);
      }
    }
    return issues;
  });

const EventsRequest = Schema.Struct({
  projectId: Schema.Finite,
  before: Schema.String,
  after: Schema.String,
  event: Schema.NullOr(Schema.String),
  distinctId: Schema.NullOr(Schema.String),
  personUuid: Schema.NullOr(Schema.String),
  personPk: Schema.NullOr(Schema.String),
  includePerson: Schema.Boolean,
  limit: Schema.Finite,
  offset: Schema.Finite,
});
export type EventsRequest = typeof EventsRequest.Type;

export const eventQuery = (page: EventsRequest, personKey?: string) =>
  `SELECT uuid,event,distinct_id,properties,timestamp,fingerprint,received_at
 FROM events WHERE timestamp > ${instant(page.after)}
 AND timestamp < ${instant(page.before)}
 ${page.event === null ? "" : `AND event = ${sqlString(page.event)}`}
 ${page.distinctId === null ? "" : `AND distinct_id = ${sqlString(page.distinctId)}`}
 ${personKey === undefined ? "" : `AND person_key = ${sqlString(personKey)}`}
 ORDER BY timestamp DESC,uuid DESC,md5(event) DESC LIMIT ${page.limit} OFFSET ${page.offset}`;
