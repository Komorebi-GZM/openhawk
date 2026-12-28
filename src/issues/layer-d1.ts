import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  or,
  sql,
} from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { Array, Effect, Layer, Schema } from "effect";

import { D1, valuesOf } from "../db/d1.ts";
import { mayContainAll, plainPart } from "../db/postgres-text.ts";
import { basinErasure } from "../db/tables/sqlite/basin.ts";
import { errorIssues } from "../db/tables/sqlite/core.ts";
import { now } from "../db/tables/sqlite/time.ts";
import type { IssueChanges } from "../server/api/issue-fields.ts";
import {
  IssueKey,
  IssueRecord,
  Issues,
  LISTED_TEXT_CHARS,
  MentionedIssue,
  RankedIssue,
  versionToCheck,
} from "./issues.ts";
import type { IssueListing, IssueMatch } from "./issues.ts";

const Erased = Schema.Struct({
  distinctId: Schema.String,
  through: Schema.String,
});

const retentionFloor = (projectId: number) => sql`(
  select max(coalesce(r.expired_before, ''), strftime(
    '%Y-%m-%dT%H:%M:%fZ', 'now', '-' || p.event_retention_days || ' days'))
  from projects p left join basin_retention r on r.project_id = p.id
  where p.id = ${projectId}
)`;

const textVersion = (projectId: number) =>
  sql`coalesce((select erasure_epoch from basin_identity_state
    where project_id = ${projectId}), 0)`;

const TEXTS = {
  full: (column: SQLWrapper) => column,
  listed: (column: SQLWrapper) => {
    const suffix = sql`'… [truncated from ' || length(${column}) || ' chars]'`;
    return sql`case when length(${column}) <= ${LISTED_TEXT_CHARS} then ${column}
      else substr(${column}, 1, ${LISTED_TEXT_CHARS} - length(${suffix})) || ${suffix} end`;
  },
  searched: (column: SQLWrapper) =>
    sql`substr(${column}, 1, ${LISTED_TEXT_CHARS})`,
};

const titleOf = (projectId: number, text: keyof typeof TEXTS) => ({
  name: sql`case when ${errorIssues.nameEdited}
    or ${errorIssues.firstSeen} >= ${retentionFloor(projectId)}
    then ${TEXTS[text](errorIssues.name)} end`.as("shown_name"),
  description: sql`case when ${errorIssues.descriptionEdited}
    or ${errorIssues.firstSeen} >= ${retentionFloor(projectId)}
    then ${TEXTS[text](errorIssues.description)} end`.as("shown_description"),
});

const RANKED = {
  fingerprint: errorIssues.fingerprint,
  id: errorIssues.id,
  severity: errorIssues.severity,
  firstSeen: errorIssues.firstSeen,
};

const recordOf = (projectId: number, text: keyof typeof TEXTS) => ({
  ...RANKED,
  ...titleOf(projectId, text),
  nameEdited: errorIssues.nameEdited,
  descriptionEdited: errorIssues.descriptionEdited,
  status: errorIssues.status,
  lastSeen: errorIssues.lastSeen,
  resolvedAt: errorIssues.resolvedAt,
  resolvedUntil: errorIssues.resolvedUntil,
  occurrences: sql`cast(${errorIssues.occurrences} as text)`
    .mapWith(String)
    .as("occurrence_count"),
  textVersion: textVersion(projectId).mapWith(Number).as("text_version"),
});

const retained = (projectId: number) =>
  sql`${errorIssues.lastSeen} >= ${retentionFloor(projectId)}`;

const listed = ({ projectId, status, seenSince }: IssueListing) =>
  and(
    eq(errorIssues.projectId, projectId),
    status === null ? undefined : eq(errorIssues.status, status),
    seenSince === null
      ? undefined
      : sql`${errorIssues.lastSeen} >= ${seenSince}`,
    retained(projectId),
  );

const matched = ({
  projectId,
  fingerprints,
  status,
  firstSeenAfter,
}: IssueMatch) =>
  and(
    eq(errorIssues.projectId, projectId),
    inArray(errorIssues.fingerprint, valuesOf(fingerprints)),
    status === null ? undefined : eq(errorIssues.status, status),
    firstSeenAfter === null
      ? undefined
      : sql`${errorIssues.firstSeen} > ${firstSeenAfter}`,
  );

const own = (projectId: number, id: string) =>
  and(
    eq(errorIssues.projectId, projectId),
    eq(errorIssues.id, id.toLowerCase()),
  );

const columnsOf = (changes: IssueChanges) => {
  const { severity, name, description } = changes;
  const until = changes.resolved_until ?? null;
  const status = sql`coalesce(${changes.status ?? null}, ${errorIssues.status})`;
  return {
    status,
    ...(severity === undefined ? {} : { severity }),
    ...(name === undefined ? {} : { name, nameEdited: true }),
    ...(description === undefined
      ? {}
      : { description, descriptionEdited: true }),
    resolvedAt: sql`case
      when ${status} = ${errorIssues.status} then ${errorIssues.resolvedAt}
      when ${status} = 'resolved' then ${now}
      else null end`,
    resolvedUntil: sql`case
      when ${status} <> 'resolved' then null
      when ${until} is not null then ${until}
      when ${errorIssues.status} = 'resolved' then ${errorIssues.resolvedUntil}
      else 'next_occurrence' end`,
  };
};

export const IssuesD1 = Layer.effect(
  Issues,
  Effect.map(D1, ({ db, rows }) =>
    Issues.of({
      page: (page) =>
        rows(
          IssueRecord,
          db
            .select(recordOf(page.projectId, "listed"))
            .from(errorIssues)
            .where(listed(page))
            .orderBy(
              ...(page.newestFirst === true
                ? [desc(errorIssues.createdAt), desc(errorIssues.id)]
                : [desc(errorIssues.lastSeen), desc(errorIssues.id)]),
            )
            .limit(page.limit)
            .offset(page.offset),
        ),
      count: (listing) =>
        Effect.flatMap(
          rows(
            Schema.Struct({ total: Schema.Finite }),
            db
              .select({ total: count() })
              .from(errorIssues)
              .where(listed(listing)),
          ),
          (found) =>
            Effect.map(
              Effect.fromOption(Array.head(found)),
              ({ total }) => total,
            ),
        ),
      any: (projectId) =>
        Effect.map(
          rows(
            Schema.Struct({ id: Schema.String }),
            db
              .select({ id: errorIssues.id })
              .from(errorIssues)
              .where(eq(errorIssues.projectId, projectId))
              .limit(1),
          ),
          Array.isReadonlyArrayNonEmpty,
        ),
      get: (projectId, id) =>
        Effect.map(
          rows(
            IssueRecord,
            db
              .select(recordOf(projectId, "full"))
              .from(errorIssues)
              .where(and(own(projectId, id), retained(projectId))),
          ),
          Array.head,
        ),
      update: (update) => {
        const version = versionToCheck(update);
        return Effect.map(
          rows(
            Schema.Unknown,
            db
              .update(errorIssues)
              .set(columnsOf(update.changes))
              .where(
                and(
                  own(update.projectId, update.id),
                  version === undefined
                    ? undefined
                    : sql`${textVersion(update.projectId)} = ${version}`,
                ),
              )
              .returning({ id: errorIssues.id }),
          ),
          Array.isReadonlyArrayNonEmpty,
        );
      },
      ranked: (match) =>
        rows(
          RankedIssue,
          db.select(RANKED).from(errorIssues).where(matched(match)),
        ),
      matching: (match) =>
        rows(
          IssueRecord,
          db
            .select(recordOf(match.projectId, "listed"))
            .from(errorIssues)
            .where(matched(match)),
        ),
      mentioning: ({ firstSeenAfter, words, id, after, limit, ...listing }) =>
        rows(
          MentionedIssue,
          db
            .select({ ...RANKED, ...titleOf(listing.projectId, "searched") })
            .from(errorIssues)
            .where(
              and(
                listed(listing),
                after === null ? undefined : gt(errorIssues.fingerprint, after),
                firstSeenAfter === null
                  ? undefined
                  : sql`${errorIssues.firstSeen} > ${firstSeenAfter}`,
                or(
                  id === null ? undefined : eq(errorIssues.id, id),
                  mayContainAll(
                    sql`(coalesce(${TEXTS.searched(errorIssues.name)}, '') || ' ' || coalesce(${TEXTS.searched(errorIssues.description)}, ''))`,
                    words.map((word) => plainPart(word)),
                  ),
                ),
              ),
            )
            .orderBy(asc(errorIssues.fingerprint))
            .limit(limit),
        ),
      byFingerprint: (projectId, fingerprints) =>
        rows(
          IssueKey,
          db
            .select({
              fingerprint: errorIssues.fingerprint,
              id: errorIssues.id,
            })
            .from(errorIssues)
            .where(
              and(
                eq(errorIssues.projectId, projectId),
                inArray(errorIssues.fingerprint, valuesOf(fingerprints)),
              ),
            ),
        ),
      profilesErasedThrough: (projectId, distinctIds) =>
        Effect.map(
          rows(
            Erased,
            db
              .select({
                distinctId: basinErasure.distinctId,
                through: sql`${basinErasure.profilesThrough}`
                  .mapWith(String)
                  .as("through"),
              })
              .from(basinErasure)
              .where(
                and(
                  eq(basinErasure.projectId, projectId),
                  inArray(basinErasure.distinctId, valuesOf(distinctIds)),
                  gt(basinErasure.profileGeneration, 0),
                  isNotNull(basinErasure.profilesThrough),
                ),
              ),
          ),
          (found) =>
            new Map(
              found.map(({ distinctId, through }) => [distinctId, through]),
            ),
        ),
    }),
  ),
);
