import { and, desc, eq, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { DateTime, Effect, Schema } from "effect";

import type { D1, ScanPace, ScanSteps } from "../db/d1.ts";
import { persons } from "../db/tables/sqlite/core.ts";
import { Timestamp } from "../server/api/row-schemas.ts";
import { Candidate, inProject, partsOf, scanOf } from "./layer-d1-scan.ts";
import type { PersonFilter } from "./persons.ts";

export const PEOPLE_PER_PIECE = 2000;
export const COUNTED_PER_PIECE = 100_000;

export const newestFirst = [desc(persons.createdAt), desc(persons.id)];

const Position = Schema.Struct({ createdAt: Timestamp, id: Schema.String });
type Position = typeof Position.Type;

const Counted = Schema.Struct({
  people: Schema.Finite,
  last: Schema.NullOr(Schema.fromJsonString(Position)),
});

const lastOf = (column: SQL, size: number) =>
  sql`(select ${column} from piece
    order by created_at desc, id desc limit 1 offset ${size - 1})`;

const Scanned = Schema.Struct({
  ...Candidate.fields,
  isLast: Schema.BooleanFromBit,
});

interface ScanLimits {
  readonly wanted: number;
  readonly pace: ScanPace;
  readonly testing: ScanSteps;
}

export const isEveryone = (filter: PersonFilter) =>
  filter.properties.length === 0 &&
  filter.email === undefined &&
  filter.distinctId === undefined &&
  filter.search === undefined;

export const pieces = ({ db, rows }: D1["Service"]) => {
  const pieceOf = (
    projectId: number,
    after: Position | undefined,
    people: number,
  ) =>
    db.$with("piece").as(
      db
        .select({
          at: sql<number>`rowid`.as("at"),
          createdAt: persons.createdAt,
          id: persons.id,
        })
        .from(persons)
        .where(
          and(
            eq(persons.projectId, projectId),
            after === undefined
              ? undefined
              : sql`(${persons.createdAt}, ${persons.id}) <
                  (${DateTime.formatIso(after.createdAt)}, ${after.id})`,
          ),
        )
        .orderBy(...newestFirst)
        .limit(people),
    );
  const scanned = (
    projectId: number,
    scan: ReturnType<typeof scanOf>,
    ids: Set<string>,
    { wanted, pace, testing }: ScanLimits,
  ) =>
    Effect.gen(function* () {
      const keep = (found: readonly Candidate[]) =>
        Effect.gen(function* () {
          for (const row of found) {
            if (ids.size >= wanted) {
              return;
            }
            if (yield* scan.test(row, testing)) {
              ids.add(row.id);
            }
          }
        });
      if (scan.named) {
        yield* pace;
        yield* keep(
          yield* rows(
            Candidate,
            db
              .select(scan.columns)
              .from(persons)
              .where(and(inProject(projectId, scan), scan.where))
              .orderBy(...newestFirst),
          ),
        );
        return;
      }
      let after: Position | undefined;
      do {
        const size = yield* pace;
        const piece = pieceOf(projectId, after, size);
        const isLast = sql`persons.id is ${lastOf(sql`id`, size)}`;
        const found: readonly (typeof Scanned.Type)[] = yield* rows(
          Scanned,
          db
            .with(piece)
            .select({ ...scan.columns, isLast: isLast.as("is_last") })
            .from(piece)
            .crossJoin(persons)
            .where(
              and(
                sql`persons.rowid = ${piece.at}`,
                scan.where === undefined ? undefined : or(scan.where, isLast),
              ),
            )
            .orderBy(desc(piece.createdAt), desc(piece.id)),
        );
        yield* keep(found);
        after = found.find((row) => row.isLast);
      } while (after !== undefined && ids.size < wanted);
    });
  const matching = (
    projectId: number,
    filter: PersonFilter,
    limits: ScanLimits,
  ) =>
    Effect.gen(function* () {
      const ids = new Set<string>();
      for (const part of partsOf(filter.search)) {
        if (ids.size < limits.wanted) {
          const scan = scanOf(projectId, filter, part);
          yield* scanned(projectId, scan, ids, limits);
        }
      }
      return [...ids];
    });
  const everyone = (projectId: number, pace: ScanPace) =>
    Effect.gen(function* () {
      let after: Position | undefined;
      let total = 0;
      do {
        const size = yield* pace;
        const piece = pieceOf(projectId, after, size);
        const [counted] = yield* rows(
          Counted,
          db
            .with(piece)
            .select({
              people: sql`count(*)`.as("people"),
              last: lastOf(
                sql`json_object('createdAt', created_at, 'id', id)`,
                size,
              ).as("last"),
            })
            .from(piece),
        );
        total += counted?.people ?? 0;
        after = counted?.last ?? undefined;
      } while (after !== undefined);
      return total;
    });
  return { matching, everyone };
};
