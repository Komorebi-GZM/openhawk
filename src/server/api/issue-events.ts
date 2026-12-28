import { Clock, Effect } from "effect";

import { Issues } from "../../issues/issues.ts";
import { isUuid } from "../lib/ids.ts";
import { readTogether } from "../storage/basin-reader.ts";
import { receivedBy } from "../storage/person-identity.ts";
import { findEvents } from "./basin-events.ts";
import type { ProjectCaller } from "./envelope.ts";
import { invalidInput } from "./errors.ts";
import { BEFORE_SLACK_MS } from "./events-params.ts";
import { NO_PERSON } from "./issue-events-schemas.ts";
import { findIssueRow } from "./issues.ts";
import { LAKE_ANSWERS } from "./lake-answers.ts";
import { personsByDistinctId } from "./persons.ts";
import { boundedLakeRead, laneOf } from "./query-slots.ts";
import { momentOf } from "./relative-dates.ts";
import type { IssueEventsQuery } from "./request-bodies.ts";
import { iso } from "./row-schemas.ts";

type IssueEventsSource = (typeof IssueEventsQuery.Type)["source"];

const DEFAULT_LIMIT = 100;

const ofIssue = (id: string) => `issue_id = toUUID('${id}')`;

const eventsBetween = (
  { after = "-24h", before }: IssueEventsSource,
  timezone: string,
) =>
  Effect.gen(function* resolveRange() {
    const now = yield* Clock.currentTimeMillis;
    const reading = { now, timezone };
    const [time, uuid] = before?.split(/\|(?<uuid>.*)/su) ?? [];
    if (uuid !== undefined && !isUuid(uuid)) {
      return yield* invalidInput(
        "before must be a time, or the nextCursor of an earlier page.",
        "before",
      );
    }
    const upper =
      time === undefined
        ? new Date(now + BEFORE_SLACK_MS).toISOString()
        : yield* momentOf("before", time, reading);
    const range = {
      ...(after === "all"
        ? {}
        : { lower: yield* momentOf("after", after, reading) }),
      upper,
    };
    return uuid === undefined
      ? { range }
      : { range, before: { time: upper, uuid } };
  });

export const issueEventsAnswer = (
  { issueId, source }: typeof IssueEventsQuery.Type,
  { caller, projectId, timezone }: ProjectCaller["Service"],
) =>
  Effect.gen(function* issueEvents() {
    const issue = yield* findIssueRow(projectId, issueId);
    if (source.where[0] !== ofIssue(issueId)) {
      return yield* invalidInput(
        `where must be ["${ofIssue(issueId)}"].`,
        "where",
      );
    }
    const { limit = DEFAULT_LIMIT, offset = 0 } = source;
    const rows = yield* findEvents(projectId, issue, {
      limit: limit + 1,
      offset,
      ...(yield* eventsBetween(source, timezone)),
    });
    const shown = rows.slice(0, limit);
    const last = rows.length > limit ? shown.at(-1) : undefined;
    const distinctIds = [...new Set(shown.map((row) => row.distinctId))];
    const people = yield* personsByDistinctId(projectId, distinctIds);
    const erased = yield* (yield* Issues).profilesErasedThrough(
      projectId,
      distinctIds,
    );
    return {
      columns: source.select,
      types: [],
      hasMore: rows.length > limit,
      nextCursor:
        last === undefined ? null : `${iso(last.timestamp)}|${last.uuid}`,
      results: shown.map((row) => {
        const through = erased.get(row.distinctId);
        const person =
          through !== undefined && receivedBy(row.receivedAt, through)
            ? undefined
            : people.get(row.distinctId);
        const properties: Readonly<Record<string, unknown>> = row.properties;
        const columns = {
          "*": {
            uuid: row.uuid,
            event: row.event,
            properties,
            timestamp: iso(row.timestamp),
            team_id: projectId,
            distinct_id: row.distinctId,
            elements_chain: "",
            created_at: row.receivedAt,
            person_mode:
              properties["$process_person_profile"] === false
                ? "propertyless"
                : "full",
          },
          timestamp: iso(row.timestamp),
          person: {
            distinct_id: row.distinctId,
            ...(person !== undefined && {
              uuid: person.uuid,
              created_at: person.created_at,
              properties: person.properties,
            }),
          },
          person_display_name: {
            display_name: person?.name ?? row.distinctId,
            id: person?.uuid ?? NO_PERSON,
            distinct_id: row.distinctId,
          },
        };
        return source.select.map((name) => columns[name]);
      }),
    };
  }).pipe(readTogether(projectId), Effect.catchTags(LAKE_ANSWERS), (read) =>
    boundedLakeRead(projectId, laneOf(caller), read),
  );
