import { createHash } from "node:crypto";

import { DateTime, Effect } from "effect";

import { sqlString } from "../../cloud/lake/lake-sql.ts";
import type { IssueRecord } from "../../issues/issues.ts";
import { LISTED_TEXT_CHARS } from "../../issues/issues.ts";
import {
  CUT_MARK,
  MAX_SENT_TITLE_BYTES,
} from "../errors/exception-properties.ts";
import type { Engine } from "../hawkql/printer.ts";
import { spell } from "../hawkql/printer.ts";
import { readEvents } from "../storage/basin-reader.ts";
import type { ScopeRange } from "../storage/basin-scope.ts";
import { EventQuery } from "../storage/event-query.ts";
import { exceptionsIn } from "./basin-events.ts";
import { truncatedText } from "./issue-event-fields.ts";
import { oneOf } from "./issue-search-conditions.ts";
import { iso } from "./row-schemas.ts";

const HOUR_MS = 3_600_000;
const BLANKS = sqlString(
  "\t\n\v\f\r \u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF",
);

const LISTED_CUT = /… \[truncated from (?<chars>\d+) chars\]$/u;

const PROPERTY = {
  name: { sent: "$issue_name", first: "$exception_types" },
  description: { sent: "$issue_description", first: "$exception_values" },
} as const;

const MAX_CHARACTER_BYTES = 4;

const cutTitle = (title: string, sent: string) => {
  const bytes = Buffer.byteLength(sent);
  return sent.endsWith(CUT_MARK) &&
    bytes <= MAX_SENT_TITLE_BYTES &&
    bytes > MAX_SENT_TITLE_BYTES - MAX_CHARACTER_BYTES
    ? `concat(left(${title}, ${Array.from(sent, (char) => char).length - CUT_MARK.length}), '${CUT_MARK}')`
    : "NULL";
};

export const keptRange = ({
  firstSeen,
  lastSeen,
}: IssueRecord): ScopeRange => ({
  lower: iso(firstSeen),
  upper: new Date(DateTime.toEpochMillis(lastSeen) + HOUR_MS).toISOString(),
});

export const isShownAs = (sent: string, text: string) =>
  [text, truncatedText(text, LISTED_TEXT_CHARS)].some(
    (shown) => shown.trim() === sent,
  );

const digest = (text: string) =>
  `md5(ltrim(rtrim(${text}, ${BLANKS}), ${BLANKS}))`;

export const sentTextQuery = (
  engine: Engine,
  range: ScopeRange,
  fingerprint: string,
  field: keyof typeof PROPERTY,
  sent: string,
) => {
  const texts = spell(engine, "json_array", [
    "properties",
    sqlString(PROPERTY[field].first),
  ]);
  const title = spell(engine, "json_string", [
    "properties",
    sqlString(PROPERTY[field].sent),
  ]);
  const titleBytes = `length(${spell(engine, "encode", [title, "'hex'"])}) / 2`;
  const first = `concat('{"text":', coalesce((${texts})[1], 'null'), '}')`;
  const isCut =
    Number(LISTED_CUT.exec(sent)?.groups?.["chars"]) > LISTED_TEXT_CHARS;
  const shown = [
    "message",
    ...(isCut
      ? [`concat(left(message, ${LISTED_TEXT_CHARS} - length(suffix)), suffix)`]
      : []),
  ];
  return `SELECT 1 AS found FROM (
 SELECT message, concat('… [truncated from ', CAST(length(message) AS VARCHAR), ' chars]') AS suffix FROM (
 SELECT CASE WHEN ${title} IS NULL THEN ${spell(engine, "json_text", [first, "'text'"])}
 WHEN ${titleBytes} > ${MAX_SENT_TITLE_BYTES} THEN ${cutTitle(title, sent)}
 ELSE ${title} END AS message FROM events
 WHERE ${exceptionsIn(range)} AND ${oneOf("fingerprint", [fingerprint])}
 ) AS texts ) AS shown
 WHERE '${createHash("md5").update(sent).digest("hex")}' IN (${shown.map((text) => digest(text)).join(",\n ")}) LIMIT 1`;
};

export const cameFromAnEvent = (
  projectId: number,
  issue: IssueRecord,
  field: keyof typeof PROPERTY,
  sent: string,
) =>
  Effect.gen(function* compareWithEvents() {
    const { engine } = yield* EventQuery;
    const range = keptRange(issue);
    const { rows } = yield* readEvents(
      projectId,
      sentTextQuery(engine, range, issue.fingerprint, field, sent),
      { range },
    );
    return rows.length > 0;
  });
