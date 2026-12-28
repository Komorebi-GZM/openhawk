import { Clock, Effect, Option, Result } from "effect";

import { lakeInstant } from "../../cloud/lake/lake-timestamp.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import { Issues } from "../../issues/issues.ts";
import { Persons } from "../../persons/persons.ts";
import { RESPONSE_BYTES, withinDeadline } from "../hawkql/admission.ts";
import type { Expr } from "../hawkql/ast.ts";
import { SqlParserWasm } from "../hawkql/config.ts";
import { runHawkQL } from "../hawkql/execute.ts";
import { parseExpression } from "../hawkql/parser.ts";
import { jsonBytes } from "../lib/bytes.ts";
import { isUuid } from "../lib/ids.ts";
import type { ProjectCaller } from "./envelope.ts";
import type { ApiError } from "./errors.ts";
import { invalidInput } from "./errors.ts";
import {
  BEFORE_SLACK_MS,
  isPersonPk,
  literalTextProblem,
  timeParam,
} from "./events-params.ts";
import { resultTooLarge } from "./lake-answers.ts";
import { laneOf } from "./query-slots.ts";
import type { EventsQuery } from "./request-bodies.ts";
import { shrinkingPage } from "./shrinking-page.ts";

type Row = readonly unknown[];

const DEFAULT_LIMIT = 100;
const DEFAULT_AFTER = "-24h";
const CURSOR_BYTES = 128;
const DIGEST = /^[\da-f]{32}$/u;
const EVENT_DIGEST = "lower(hex(MD5(events.event)))";
const CURSOR: readonly string[] = ["timestamp", "uuid", EVENT_DIGEST];
const FIELDS: readonly string[] = ["uuid", "event", "distinct_id", "timestamp"];
const GROUP = /^\$group_[0-4]$/u;
const FINGERPRINT = "properties.$exception_fingerprint";

interface Column {
  readonly source: string;
  readonly issue?: true;
}

const textSource = (text: string) =>
  `'${text.replaceAll(/[\\']/gu, String.raw`\$&`)}'`;

const sentText = (expr: Expr): string | undefined => {
  if (expr.kind !== "call" || expr.name !== "JSONExtractString") {
    return undefined;
  }
  const [from, key, ...deeper] = expr.args;
  return from?.kind === "field" &&
    from.chain.join(".") === "properties" &&
    key?.kind === "constant" &&
    typeof key.value === "string" &&
    deeper.length === 0
    ? `JSONExtractString(properties, ${textSource(key.value)})`
    : undefined;
};

const columnOf = (text: string): Effect.Effect<Column, ApiError> => {
  const parsed = Result.try(() => parseExpression(text));
  const sent = Result.isSuccess(parsed) ? sentText(parsed.success) : undefined;
  if (sent !== undefined) {
    return Effect.succeed({ source: sent });
  }
  const [name = "", key, ...deeper] =
    Result.isSuccess(parsed) && parsed.success.kind === "field"
      ? parsed.success.chain
      : [];
  if (key === undefined && FIELDS.includes(name)) {
    return Effect.succeed({ source: name });
  }
  if (name !== "properties" || key === undefined || deeper.length > 0) {
    return Effect.fail(
      invalidInput(
        `OpenHawk can't select ${text} here yet. Select ${FIELDS.join(", ")} or properties.<name>, or use a HogQLQuery.`,
        "select",
      ),
    );
  }
  if (key === "$exception_issue_id") {
    return Effect.succeed({ source: FINGERPRINT, issue: true });
  }
  return Effect.succeed({
    source: GROUP.test(key) ? `nullIf(${key}, '')` : `${text}\n`,
  });
};

const boundaryOf = (
  name: "before" | "after",
  sent: string,
  reading: { readonly now: number; readonly timezone: string },
) =>
  Effect.gen(function* readBoundary() {
    const [text = "", uuid, digest, ...rest] = sent.split("|");
    const sign = name === "before" ? "<" : ">";
    const invalid =
      uuid !== undefined &&
      (!isUuid(uuid) ||
        (digest !== undefined && !DIGEST.test(digest)) ||
        rest.length > 0 ||
        Number.isNaN(Date.parse(text)));
    if (invalid) {
      return yield* invalidInput(
        `${name} must be a time, or the nextCursor of an earlier page.`,
        name,
      );
    }
    const at = textSource(lakeInstant(yield* timeParam(name, text, reading)));
    if (uuid === undefined) {
      return [`events.timestamp ${sign} ${at}`];
    }
    const id = textSource(uuid.toLowerCase());
    const tied =
      digest === undefined
        ? ""
        : ` OR (events.uuid = ${id} AND ${EVENT_DIGEST} ${sign} ${textSource(digest)})`;
    return [
      `events.timestamp ${sign}= ${at}`,
      `(events.timestamp ${sign} ${at} OR events.uuid ${sign} ${id}${tied})`,
    ];
  });

const ownedBy = (projectId: number, person: string) =>
  Effect.map(
    Effect.flatMap(Persons, (people) => people.get(projectId, person)),
    Option.match({
      onNone: () => "false",
      onSome: ({ id }) => `events.person_id = ${textSource(id)}`,
    }),
  );

const given = (text: string | null | undefined) =>
  text === "" ? undefined : (text ?? undefined);

const conditionsOf = (
  query: typeof EventsQuery.Type,
  { projectId, timezone }: ProjectCaller["Service"],
) =>
  Effect.gen(function* readConditions() {
    const event = given(query.event);
    const personId = given(query.personId);
    const after = given(query.after);
    const problem = literalTextProblem("event", [event]);
    if (problem !== undefined) {
      return yield* problem;
    }
    if (personId !== undefined && !isUuid(personId) && !isPersonPk(personId)) {
      return yield* invalidInput(
        "personId must be a person's UUID or number.",
        "personId",
      );
    }
    const now = yield* Clock.currentTimeMillis;
    const reading = { now, timezone };
    return [
      ...(yield* boundaryOf(
        "before",
        given(query.before) ?? new Date(now + BEFORE_SLACK_MS).toISOString(),
        reading,
      )),
      ...(after === "all"
        ? []
        : yield* boundaryOf("after", after ?? DEFAULT_AFTER, reading)),
      ...(event === undefined ? [] : [`events.event = ${textSource(event)}`]),
      ...(personId === undefined ? [] : [yield* ownedBy(projectId, personId)]),
    ];
  });

const issuesOf = (projectId: number, fingerprints: readonly unknown[]) =>
  Effect.gen(function* readIssues() {
    const keys = fingerprints.filter((key) => typeof key === "string");
    const issues =
      keys.length === 0
        ? []
        : yield* (yield* Issues).byFingerprint(projectId, [...new Set(keys)]);
    return new Map<unknown, string>(
      issues.map(({ fingerprint, id }) => [fingerprint, id]),
    );
  });

const fittingRows = (
  rows: readonly Row[],
  columns: readonly number[],
  envelopeBytes: number,
) =>
  Effect.gen(function* fitRows() {
    let size = envelopeBytes;
    if (size > RESPONSE_BYTES) {
      return yield* resultTooLarge(RESPONSE_BYTES);
    }
    const fitting: Row[] = [];
    for (const [index, row] of rows.entries()) {
      const bytesOf = row.map((cell) => jsonBytes(cell ?? null) + ",".length);
      size += columns.reduce(
        (total, place) => total + (bytesOf[place] ?? 0),
        "[],".length,
      );
      if (size > RESPONSE_BYTES) {
        return index === 0 ? yield* resultTooLarge(RESPONSE_BYTES) : fitting;
      }
      fitting.push(columns.map((place) => row[place]));
    }
    return fitting;
  });

export const eventsQueryAnswer = (
  query: typeof EventsQuery.Type,
  project: ProjectCaller["Service"],
) =>
  Effect.gen(function* answerEventsQuery() {
    const { caller, projectId, timezone } = project;
    const columns = yield* Effect.forEach(query.select, columnOf);
    const conditions = yield* conditionsOf(query, project);
    const byTime =
      (query.orderBy ?? null) !== null || query.select.includes("timestamp");
    const resumes =
      byTime && columns.some(({ source }) => source === "timestamp");
    const sources = [
      ...new Set([
        ...columns.map(({ source }) => source),
        ...(resumes ? CURSOR : []),
      ]),
    ];
    const order = byTime
      ? CURSOR.map((source) => `${source} DESC`).join(", ")
      : "1 ASC";
    const text = `SELECT ${sources.join(", ")} FROM events WHERE ${conditions.join(" AND ")} ORDER BY ${order}`;
    const limit = query.limit ?? DEFAULT_LIMIT;
    const offset = query.offset ?? 0;
    yield* loadParser(yield* SqlParserWasm);
    const read = (size: number) =>
      runHawkQL(projectId, text, {
        tier: "user",
        defaultLimit: size,
        offset,
        personalKey: false,
        timezone,
        lane: laneOf(caller),
        filters: undefined,
        values: undefined,
      });
    const { rows: found } = yield* withinDeadline(
      resumes
        ? shrinkingPage(limit, read)
        : Effect.map(read(limit), (rows) => ({ rows })),
    );
    const placeOf = new Map(sources.map((source, place) => [source, place]));
    const fingerprintOf = (row: Row) => row[placeOf.get(FINGERPRINT) ?? -1];
    const issues = yield* issuesOf(
      projectId,
      columns.some(({ issue }) => issue === true)
        ? found.results.map((row) => fingerprintOf(row))
        : [],
    );
    const envelope = {
      columns: query.select,
      types: columns.map(
        ({ source }) => found.types[placeOf.get(source) ?? -1] ?? "String",
      ),
      hogql: `${text} LIMIT ${limit} OFFSET ${offset}`,
      limit,
      offset,
    };
    const results = yield* fittingRows(
      found.results.map((row) => [
        ...row,
        issues.get(fingerprintOf(row)) ?? null,
      ]),
      columns.map(({ source, issue }) =>
        issue === true ? sources.length : (placeOf.get(source) ?? -1),
      ),
      jsonBytes({ ...envelope, results: [], hasMore: false, nextCursor: "" }) +
        CURSOR_BYTES,
    );
    const hasMore = found.truncated || results.length < found.results.length;
    const last = found.results[results.length - 1];
    return {
      ...envelope,
      results,
      hasMore,
      nextCursor:
        resumes && hasMore && last !== undefined
          ? CURSOR.map((source) => String(last[sources.indexOf(source)])).join(
              "|",
            )
          : null,
    };
  });
