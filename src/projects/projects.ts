import { Clock, Context, Data, Effect, Predicate, Schema } from "effect";
import type { DateTime, Option } from "effect";

import type { DatabaseFailure, QueryFailure } from "../db/failure.ts";
import { Timestamp } from "../server/api/row-schemas.ts";

export const ProjectRecord = Schema.Struct({
  id: Schema.Finite,
  uuid: Schema.String,
  token: Schema.String,
  name: Schema.String,
  anonymizeIps: Schema.Boolean,
  replayRetentionDays: Schema.Finite,
  settings: Schema.Record(Schema.String, Schema.Unknown),
  ingestedEvent: Schema.Boolean,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  deletingAt: Schema.NullOr(Timestamp),
});
export type ProjectRecord = typeof ProjectRecord.Type;

export const TokenRow = Schema.Struct({
  id: Schema.FiniteFromString,
  digest: Schema.String,
  anonymizeIps: Schema.Boolean,
  settings: Schema.Record(Schema.String, Schema.Unknown),
});
export type TokenRow = typeof TokenRow.Type;

export const RecordingRow = Schema.Struct({
  ...TokenRow.fields,
  erased: Schema.Array(Schema.String),
});
export type RecordingRow = typeof RecordingRow.Type;

export const CaptureRow = Schema.Struct({
  id: Schema.FiniteFromString,
  digest: Schema.String,
  anonymizeIps: Schema.Boolean,
  recordingSet: Schema.Boolean,
  recordingOptIn: Schema.Unknown,
  erased: Schema.Array(Schema.String),
});
export type CaptureRow = typeof CaptureRow.Type;

export type SessionsByDigest = Readonly<Record<string, readonly string[]>>;

export interface ProjectFilter {
  readonly search: string;
  readonly tags: readonly string[];
  readonly anyTag: boolean;
}

export interface ProjectPage extends ProjectFilter {
  readonly limit: number;
  readonly offset: number;
}

export interface Author {
  readonly authorId: string | null;
  readonly authorEmail: string | null;
}

export interface StarterInsight {
  readonly shortId: string;
  readonly name: string;
  readonly query: string;
  readonly layouts: string;
}

export interface NewProject {
  readonly token: string;
  readonly name: string | null;
  readonly anonymizeIps: boolean;
  readonly retentionDays: number;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly author: Author;
  readonly starters: readonly StarterInsight[];
}

export interface ProjectChanges {
  readonly token: string | null;
  readonly name: string | null;
  readonly anonymizeIps: boolean | null;
  readonly retentionDays: number | null;
  readonly replaced: Readonly<Record<string, unknown>>;
  readonly merged: Readonly<Record<string, unknown>>;
  readonly combined: Readonly<Record<string, (stored: unknown) => unknown>>;
  readonly touchesTeam: boolean;
}

export const settingsAfter = (
  settings: Readonly<Record<string, unknown>>,
  { combined, merged, replaced }: ProjectChanges,
) => ({
  ...settings,
  ...replaced,
  ...Object.fromEntries(
    Object.entries(merged).map(([name, value]) => {
      const before = settings[name];
      return [
        name,
        Predicate.isObject(before) && Predicate.isObject(value)
          ? { ...before, ...value }
          : value,
      ];
    }),
  ),
  ...Object.fromEntries(
    Object.entries(combined).map(([name, combine]) => [
      name,
      combine(settings[name]),
    ]),
  ),
});

export class TokenTaken extends Data.TaggedError("TokenTaken") {}

export class NameTaken extends Data.TaggedError("NameTaken") {}

export const withoutCase = (text: string) =>
  text.toUpperCase().normalize("NFC");

export const nameKey = (name: string) => withoutCase(name.trim());

const DEFAULT_NAME = "Default project";
export const DEFAULT_NAME_KEY = nameKey(DEFAULT_NAME);

export const nextDefaultName = (nameKeys: readonly string[]): string => {
  const taken = new Set(nameKeys);
  if (!taken.has(DEFAULT_NAME_KEY)) {
    return DEFAULT_NAME;
  }
  let suffix = 2;
  while (taken.has(`${DEFAULT_NAME_KEY} ${suffix}`)) {
    suffix += 1;
  }
  return `${DEFAULT_NAME} ${suffix}`;
};

export const LiveProject = Schema.Struct({
  id: Schema.Finite,
  timezone: Schema.NullOr(Schema.String),
});
type LiveProject = typeof LiveProject.Type;

export const currentSecond = Effect.map(Clock.currentTimeMillis, (millis) =>
  Math.floor(millis / 1000),
);

type Answer<Value> = Effect.Effect<Value, QueryFailure>;

export class Projects extends Context.Service<
  Projects,
  {
    readonly byToken: (digest: string) => Answer<readonly TokenRow[]>;
    readonly forRecording: (
      digest: string,
      sessions: readonly string[],
    ) => Answer<readonly RecordingRow[]>;
    readonly forCapture: (
      digests: readonly string[],
      sessions: SessionsByDigest | null,
    ) => Answer<readonly CaptureRow[]>;
    readonly erasedSessions: (
      id: number,
      sessions: readonly string[],
    ) => Answer<readonly string[]>;
    readonly get: (id: number) => Answer<Option.Option<ProjectRecord>>;
    readonly live: (id: number) => Answer<Option.Option<LiveProject>>;
    readonly firstLive: (
      among: readonly number[],
    ) => Answer<Option.Option<LiveProject>>;
    readonly notLive: (ids: readonly number[]) => Answer<readonly number[]>;
    readonly page: (page: ProjectPage) => Answer<readonly ProjectRecord[]>;
    readonly count: (
      filter: ProjectFilter,
    ) => Effect.Effect<number, DatabaseFailure>;
    readonly firstCreatedAt: Effect.Effect<
      DateTime.Utc | null,
      DatabaseFailure
    >;
    readonly nameTaken: (
      name: string,
      except: number | null,
    ) => Answer<boolean>;
    readonly tokenTaken: (
      token: string,
      except: number | null,
    ) => Answer<boolean>;
    readonly create: (
      project: NewProject,
    ) => Effect.Effect<ProjectRecord, DatabaseFailure | NameTaken>;
    readonly createFirst: (
      project: NewProject,
    ) => Effect.Effect<void, DatabaseFailure>;
    readonly update: (
      id: number,
      changes: ProjectChanges,
    ) => Effect.Effect<ProjectRecord, DatabaseFailure | NameTaken | TokenTaken>;
    readonly markDeleting: (id: number) => Answer<Option.Option<ProjectRecord>>;
  }
>()("openhawk/Projects") {}
