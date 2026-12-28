import { Context, Schema, Struct } from "effect";
import type { Effect, Option } from "effect";

import type { DatabaseFailure, QueryFailure } from "../db/failure.ts";
import type { IssueChanges } from "../server/api/issue-fields.ts";
import { RESOLVED_UNTIL } from "../server/api/issue-fields.ts";
import { Timestamp } from "../server/api/row-schemas.ts";
import { SEVERITIES } from "../server/errors/severity.ts";

export const IssueRecord = Schema.Struct({
  fingerprint: Schema.String,
  nameEdited: Schema.Boolean,
  descriptionEdited: Schema.Boolean,
  id: Schema.String,
  status: Schema.String,
  severity: Schema.NullOr(Schema.Literals(SEVERITIES)),
  name: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  firstSeen: Timestamp,
  lastSeen: Timestamp,
  resolvedAt: Schema.NullOr(Timestamp),
  resolvedUntil: Schema.NullOr(Schema.Literals(RESOLVED_UNTIL)),
  occurrences: Schema.String,
  textVersion: Schema.Finite,
});
export type IssueRecord = typeof IssueRecord.Type;

const RankedFields = Struct.pick(IssueRecord.fields, [
  "fingerprint",
  "id",
  "severity",
  "firstSeen",
]);
export const RankedIssue = Schema.Struct(RankedFields);
export type RankedIssue = typeof RankedIssue.Type;

export const MentionedIssue = Schema.Struct({
  ...RankedFields,
  ...Struct.pick(IssueRecord.fields, ["name", "description"]),
});
export type MentionedIssue = typeof MentionedIssue.Type;

export const LISTED_TEXT_CHARS = 300;

export const IssueKey = Schema.Struct({
  fingerprint: Schema.String,
  id: Schema.String,
});

interface IssueFilter {
  readonly projectId: number;
  readonly status: string | null;
}

export interface IssueListing extends IssueFilter {
  readonly seenSince: string | null;
}

export interface IssuePage extends IssueListing {
  readonly newestFirst?: boolean;
  readonly limit: number;
  readonly offset: number;
}

export interface IssueMatch extends IssueFilter {
  readonly fingerprints: readonly string[];
  readonly firstSeenAfter: string | null;
}

export interface IssueMention extends IssueListing {
  readonly firstSeenAfter: string | null;
  readonly words: readonly string[];
  readonly id: string | null;
  readonly after: string | null;
  readonly limit: number;
}

export interface IssueUpdate {
  readonly projectId: number;
  readonly id: string;
  readonly changes: IssueChanges;
  readonly textVersion?: number | undefined;
}

export const versionToCheck = ({
  changes: { name, description },
  textVersion,
}: IssueUpdate) =>
  Boolean(name) || Boolean(description) ? textVersion : undefined;

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class Issues extends Context.Service<
  Issues,
  {
    readonly page: (page: IssuePage) => Answer<readonly IssueRecord[]>;
    readonly count: (
      listing: IssueListing,
    ) => Effect.Effect<number, DatabaseFailure>;
    readonly any: (
      projectId: number,
    ) => Effect.Effect<boolean, DatabaseFailure>;
    readonly get: (
      projectId: number,
      id: string,
    ) => Answer<Option.Option<IssueRecord>>;
    readonly update: (update: IssueUpdate) => Answer<boolean>;
    readonly ranked: (match: IssueMatch) => Answer<readonly RankedIssue[]>;
    readonly matching: (match: IssueMatch) => Answer<readonly IssueRecord[]>;
    readonly mentioning: (
      mention: IssueMention,
    ) => Answer<readonly MentionedIssue[]>;
    readonly byFingerprint: (
      projectId: number,
      fingerprints: readonly string[],
    ) => Answer<readonly (typeof IssueKey.Type)[]>;
    readonly profilesErasedThrough: (
      projectId: number,
      distinctIds: readonly string[],
    ) => Answer<ReadonlyMap<string, string>>;
  }
>()("openhawk/Issues") {}
