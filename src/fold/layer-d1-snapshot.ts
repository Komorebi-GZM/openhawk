import type { SQL } from "drizzle-orm";
import { Clock, Effect, Schema } from "effect";

import { personUuid } from "../server/storage/person-identity.ts";
import type {
  AliasState,
  Person,
  ProjectSnapshot,
  SessionState,
  StoredGroup,
  StoredReceipt,
} from "./compute/snapshot.ts";
import { later, pairKey } from "./compute/snapshot.ts";
import type { FoldFailed } from "./fold.ts";
import type { FoldConflict, FoldProbed } from "./layer-d1-failures.ts";
import { guardedQueries, openQueries, pageKeys } from "./layer-d1-reads.ts";
import {
  AliasRow,
  CountedRow,
  GroupRow,
  HiddenRow,
  IdCountRow,
  MappingRow,
  PersonRow,
  ProjectRow,
  ReceiptRow,
  SessionRow,
  StateRow,
  WindowRow,
} from "./layer-d1-rows.ts";
import type { FoldPage, ProjectRows } from "./page.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const decodeList = <Row, Encoded>(row: Schema.Codec<Row, Encoded>) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(row)));
const decodeOne = <Row, Encoded>(row: Schema.Codec<Row, Encoded>) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(row));

const decodeFound = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ found: Schema.String })),
);

export interface GuardedRead {
  readonly query: SQL;
  readonly found: string;
}

export interface PageSnapshot {
  readonly cursor: string | null;
  readonly lanes: readonly number[];
  readonly slot: number;
  readonly heavy: boolean;
  readonly guards: readonly GuardedRead[];
  readonly projects: ReadonlyMap<number, ProjectSnapshot>;
}

export type Send = (
  statements: readonly SQL[],
) => Effect.Effect<
  readonly (readonly unknown[])[],
  FoldConflict | FoldFailed | FoldProbed
>;

const readAll = <
  Guarded extends Record<string, readonly SQL[]>,
  Open extends Record<string, readonly SQL[]>,
>(
  batch: Send,
  guarded: Guarded,
  open: Open,
) =>
  Effect.gen(function* () {
    const statements = [
      ...Object.values(guarded).flat(),
      ...Object.values(open).flat(),
    ];
    const results = yield* batch(statements);
    const found = new Map(
      statements.map((statement, index) => [
        statement,
        decodeFound(results[index]).map((row) => row.found),
      ]),
    );
    const textsOf = (queries: readonly SQL[] | undefined) =>
      (queries ?? []).flatMap((query) => found.get(query) ?? []);
    return {
      guards: Object.values(guarded)
        .flat()
        .map((query) => ({ query, found: found.get(query)?.[0] ?? "" })),
      guarded: (name: keyof Guarded) => textsOf(guarded[name]),
      open: (name: keyof Open) => textsOf(open[name]),
    };
  });

const nested = <Value>() => {
  const projects = new Map<number, Map<string, Value>>();
  return (projectId: number) => {
    const known = projects.get(projectId) ?? new Map<string, Value>();
    projects.set(projectId, known);
    return known;
  };
};

const mint = (
  projects: readonly ProjectRows[],
  aliasesOf: (projectId: number) => ReadonlyMap<string, AliasState>,
) =>
  Effect.gen(function* () {
    const mintedOf = nested<string>();
    for (const { id, captured } of projects) {
      const aliases = aliasesOf(id);
      const unlinked = new Set(
        captured.flatMap((event) =>
          event.makes_person === true
            ? [event.distinct_id, event.merge_source].filter(
                (alias) =>
                  alias !== undefined &&
                  (aliases.get(alias)?.personId ?? null) === null,
              )
            : [],
        ),
      );
      const minted = yield* Effect.forEach(
        unlinked,
        (alias) =>
          Effect.map(
            personUuid(
              id,
              alias ?? "",
              aliases.get(alias ?? "")?.fence?.profileGeneration ?? 0,
            ),
            (personId) => [alias ?? "", personId] as const,
          ),
        { concurrency: "unbounded" },
      );
      for (const [alias, personId] of minted) {
        mintedOf(id).set(alias, personId);
      }
    }
    return mintedOf;
  });

const decodePersons = (texts: readonly string[]) => {
  const personsOf = nested<Person>();
  let heavy = false;
  for (const [
    projectId,
    id,
    properties,
    createdAt,
    identified,
    lastSeenAt,
    rootDistinctId,
    rootGeneration,
  ] of texts.map((text) => decodeOne(PersonRow)(text))) {
    heavy ||= properties === null;
    personsOf(projectId).set(id, {
      id,
      properties: properties ?? {},
      createdAt,
      isIdentified: identified === 1,
      lastSeenAt,
      rootDistinctId,
      rootGeneration,
    });
  }
  return { personsOf, heavy };
};

const decodeSessions = (texts: readonly string[]) => {
  const sessionsOf = nested<SessionState>();
  for (const [
    projectId,
    sessionId,
    distinctId,
    firstTimestamp,
    lastTimestamp,
    retentionPeriodDays,
    clockErrorMinutes,
    lastDeviceTime,
    firstReceivedAt,
    erasureGeneration,
  ] of texts.flatMap((text) => decodeList(SessionRow)(text))) {
    sessionsOf(projectId).set(sessionId, {
      recording:
        distinctId === null ||
        firstTimestamp === null ||
        lastTimestamp === null ||
        firstReceivedAt === null
          ? null
          : {
              distinctId,
              firstTimestamp,
              lastTimestamp,
              retentionPeriodDays: retentionPeriodDays ?? 0,
              clockErrorMinutes: clockErrorMinutes ?? 0,
              lastDeviceTime,
              firstReceivedAt,
            },
      erasureGeneration,
    });
  }
  return sessionsOf;
};

const decodeAliases = (texts: readonly string[]) => {
  const aliasesOf = nested<AliasState>();
  for (const [
    projectId,
    distinctId,
    personId,
    fenced,
    cutoffReceivedAt,
    profilesThrough,
    recordingsThrough,
    profileGeneration,
  ] of texts.flatMap((text) => decodeList(AliasRow)(text))) {
    aliasesOf(projectId).set(distinctId, {
      personId,
      fence:
        fenced === 1
          ? {
              cutoffReceivedAt,
              profilesThrough,
              recordingsThrough,
              profileGeneration: profileGeneration ?? 0,
            }
          : null,
    });
  }
  return aliasesOf;
};

export const readSnapshot = (
  batch: Send,
  page: Pick<FoldPage, "cursor" | "lane">,
  projects: readonly ProjectRows[],
  budgeted: boolean,
) =>
  Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const keys = pageKeys(projects);
    const read = yield* readAll(
      batch,
      guardedQueries(page, keys),
      openQueries(keys, budgeted),
    );
    const slot = decodeOne(WindowRow)(read.guarded("window")[0])[0];
    const aliasesOf = decodeAliases(read.guarded("aliases"));
    const sessionsOf = decodeSessions(read.guarded("sessions"));
    const { personsOf, heavy: heavyPersons } = decodePersons(
      read.open("persons"),
    );
    const idCountsOf = nested<number>();
    for (const [projectId, personId, count] of read
      .open("idCounts")
      .map((text) => decodeOne(IdCountRow)(text))) {
      idCountsOf(projectId).set(personId, count);
    }
    const mintedOf = yield* mint(projects, aliasesOf);
    const receiptsOf = nested<readonly StoredReceipt[]>();
    for (const [projectId, uuid, event, utcDay, receivedAt] of read
      .open("receipts")
      .map((text) => decodeOne(ReceiptRow)(text))) {
      const receipts = receiptsOf(projectId);
      const key = pairKey(uuid, event);
      receipts.set(key, [...(receipts.get(key) ?? []), { utcDay, receivedAt }]);
    }
    const hiddenOf = nested<string>();
    for (const [projectId, uuid, event, hideAfter] of read
      .open("hidden")
      .map((text) => decodeOne(HiddenRow)(text))) {
      hiddenOf(projectId).set(pairKey(uuid, event), hideAfter);
    }
    const typesOf = nested<number>();
    for (const [projectId, index, type] of read
      .guarded("mappings")
      .flatMap((text) => decodeList(MappingRow)(text))) {
      typesOf(projectId).set(type, index);
    }
    const groupsOf = nested<StoredGroup>();
    let heavy = heavyPersons;
    for (const [projectId, index, key, properties, createdAt] of read
      .open("groups")
      .map((text) => decodeOne(GroupRow)(text))) {
      heavy ||= properties === null;
      groupsOf(projectId).set(pairKey(index, key), {
        properties: properties ?? {},
        createdAt,
      });
    }
    const countedOf = nested<true>();
    for (const [projectId, sessionId, uuid] of read
      .open("counted")
      .map((text) => decodeOne(CountedRow)(text))) {
      countedOf(projectId).set(pairKey(sessionId, uuid), true);
    }
    const snapshots = new Map(
      read
        .guarded("projects")
        .flatMap((text) => decodeList(ProjectRow)(text))
        .map(
          ([
            projectId,
            exists,
            deletingAt,
            replayRetentionDays,
            eventRetentionDays,
            expiredBefore,
            retiredAt,
          ]): readonly [number, ProjectSnapshot] => [
            projectId,
            {
              now: new Date(nowMs).toISOString(),
              project:
                exists === 1
                  ? {
                      deletingAt,
                      replayRetentionDays: replayRetentionDays ?? 0,
                    }
                  : null,
              expiredBefore: later(
                new Date(
                  nowMs - (eventRetentionDays ?? 0) * DAY_MS,
                ).toISOString(),
                expiredBefore,
              ),
              retiredAt,
              slot,
              receipts: receiptsOf(projectId),
              hidden: hiddenOf(projectId),
              aliases: aliasesOf(projectId),
              persons: personsOf(projectId),
              idCounts: idCountsOf(projectId),
              mintedIds: mintedOf(projectId),
              groupTypes: typesOf(projectId),
              groups: groupsOf(projectId),
              sessions: sessionsOf(projectId),
              counted: new Set(countedOf(projectId).keys()),
            },
          ],
        ),
    );
    const [cursor, , lanes] = decodeOne(StateRow)(read.guarded("cursor")[0]);
    const snapshot: PageSnapshot = {
      cursor,
      lanes,
      slot,
      heavy,
      guards: read.guards,
      projects: snapshots,
    };
    return snapshot;
  });
