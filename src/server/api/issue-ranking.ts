import { DateTime, Effect } from "effect";

import { lowered } from "../../db/postgres-text.ts";
import { Issues } from "../../issues/issues.ts";
import type { MentionedIssue, RankedIssue } from "../../issues/issues.ts";
import { isUuid } from "../lib/ids.ts";
import { EventQuery } from "../storage/event-query.ts";
import type { Impact } from "./issue-impact.ts";
import { GROUPS_PER_READ, impactsAfter } from "./issue-impact.ts";
import type { Period } from "./issue-period.ts";
import type { ISSUE_ORDERS } from "./issue-query-schemas.ts";
import type { IssueFilters } from "./issue-search-conditions.ts";
import { conditionsOf, oneOf, searchWords } from "./issue-search-conditions.ts";

const TITLED_PER_READ = 100;
const SEVERITY_ORDER = ["low", "medium", "high", "critical"] as const;

export type IssueOrder = (typeof ISSUE_ORDERS)[number];

interface IssueRanking {
  readonly status: string | null;
  readonly orderBy: IssueOrder;
  readonly orderDirection: "ASC" | "DESC";
  readonly firstSeenAfter: string | null;
  readonly limit: number;
  readonly offset: number;
}

interface Found {
  readonly titleOnly: boolean;
  readonly row: RankedIssue;
  readonly impact: Impact;
}

const ranked = ({ row, impact }: Found, order: IssueOrder): number => {
  if (order === "last_seen") {
    return DateTime.toEpochMillis(impact.lastSeen);
  }
  if (order === "first_seen") {
    return DateTime.toEpochMillis(row.firstSeen);
  }
  if (order === "severity") {
    return row.severity === null ? -1 : SEVERITY_ORDER.indexOf(row.severity);
  }
  return impact[order];
};

const inOrder = (search: IssueRanking) => (left: Found, right: Found) =>
  (ranked(left, search.orderBy) - ranked(right, search.orderBy)) *
    (search.orderDirection === "ASC" ? 1 : -1) ||
  ranked(right, "last_seen") - ranked(left, "last_seen") ||
  (left.row.id < right.row.id ? 1 : -1);

const mentions = (row: MentionedIssue, words: readonly string[]) => {
  const titles = [lowered(row.name ?? ""), lowered(row.description ?? "")];
  return words.every((word) =>
    titles.some((title) => title.includes(lowered(word))),
  );
};

const titledIssues = (
  projectId: number,
  ranking: IssueRanking,
  period: Period,
  filters: IssueFilters,
  known: ReadonlySet<string>,
) =>
  Effect.gen(function* findTitledIssues() {
    const issues = yield* Issues;
    const { engine } = yield* EventQuery;
    const text = lowered((filters.searchQuery ?? "").trim());
    const words = searchWords(text);
    const found: Found[] = [];
    if (words.length === 0) {
      return found;
    }
    const where = yield* conditionsOf(engine, {
      ...filters,
      searchQuery: undefined,
    });
    let after: string | null = null;
    do {
      const rows: readonly MentionedIssue[] = yield* issues.mentioning({
        projectId,
        status: ranking.status,
        seenSince: period.lower,
        firstSeenAfter: ranking.firstSeenAfter,
        words,
        id: isUuid(text) ? text : null,
        after,
        limit: GROUPS_PER_READ,
      });
      const missed = rows.filter(
        (row) =>
          row.id === text ||
          (!known.has(row.fingerprint) && mentions(row, words)),
      );
      for (let start = 0; start < missed.length; start += TITLED_PER_READ) {
        const batch = missed.slice(start, start + TITLED_PER_READ);
        const impacts = yield* impactsAfter(projectId, period, [
          ...where,
          oneOf(
            "fingerprint",
            batch.map((row) => row.fingerprint),
          ),
        ]);
        for (const { fingerprint, id, severity, firstSeen } of batch) {
          const impact = impacts.get(fingerprint);
          if (impact !== undefined) {
            const row = { fingerprint, id, severity, firstSeen };
            found.push({ row, impact, titleOnly: true });
          }
        }
      }
      after =
        rows.length < GROUPS_PER_READ
          ? null
          : (rows.at(-1)?.fingerprint ?? null);
    } while (after !== null);
    return found;
  });

export const rankedIssues = (
  projectId: number,
  ranking: IssueRanking,
  period: Period,
  filters: IssueFilters,
) =>
  Effect.gen(function* rankIssues() {
    const issues = yield* Issues;
    const where = yield* conditionsOf((yield* EventQuery).engine, filters);
    const found: Found[] = [];
    let after: string | undefined;
    do {
      const impacts = yield* impactsAfter(projectId, period, where, after);
      const fingerprints = [...impacts.keys()];
      const rows = yield* issues.ranked({
        projectId,
        fingerprints,
        status: ranking.status,
        firstSeenAfter: ranking.firstSeenAfter,
      });
      for (const row of rows) {
        const impact = impacts.get(row.fingerprint);
        if (impact !== undefined) {
          found.push({ row, impact, titleOnly: false });
        }
      }
      after =
        fingerprints.length < GROUPS_PER_READ ? undefined : fingerprints.at(-1);
    } while (after !== undefined);
    const titled = yield* titledIssues(
      projectId,
      ranking,
      period,
      filters,
      new Set(found.map(({ row }) => row.fingerprint)),
    );
    const { limit, offset } = ranking;
    const end = offset + limit;
    const whole = new Set(titled.map(({ row }) => row.fingerprint));
    const all = [
      ...found.filter(({ row }) => !whole.has(row.fingerprint)),
      ...titled,
    ];
    const page = all.toSorted(inOrder(ranking)).slice(offset, end);
    const rows = new Map(
      (yield* issues.matching({
        projectId,
        fingerprints: page.map(({ row }) => row.fingerprint),
        status: null,
        firstSeenAfter: null,
      })).map((row) => [row.fingerprint, row]),
    );
    return {
      page: page.flatMap(({ row: { fingerprint }, titleOnly }) => {
        const row = rows.get(fingerprint);
        return row === undefined ? [] : [{ row, titleOnly }];
      }),
      hasMore: all.length > end,
    };
  });
