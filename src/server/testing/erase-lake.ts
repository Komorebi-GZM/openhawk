import { Duration, Effect, Schema } from "effect";

import { EventErasure } from "../../event-erasure/event-erasure.ts";
import { consumeBasinUncounted } from "../storage/basin-consumer.ts";
import type { EraseLimits, EraseStep } from "../storage/erase-events.ts";
import { ERASE_LIMITS, eraseEvents } from "../storage/erase-events.ts";
import { removeLeftovers } from "../storage/erasure-leftovers.ts";
import { EventFiles } from "../storage/event-files.ts";
import { EventTables } from "../storage/event-tables.ts";
import { FoldAttempts } from "../storage/fold-attempts.ts";
import { dialectSql, portableSql } from "./databases.ts";
import type { eventLake, SentEvent } from "./event-lake.ts";
import { memoryAttempts } from "./fold-attempts.ts";

export const LIMITS: EraseLimits = {
  ...ERASE_LIMITS,
  every: Duration.zero,
  settle: Duration.zero,
  scannedFiles: 2,
  merge: { ...ERASE_LIMITS.merge, every: Duration.zero },
  slice: { rows: 3, bytes: 1_000_000, windowBytes: 600 },
};

export const BEFORE = "2026-12-20T10:00:00.000Z";
export const CUTOFF = "2026-12-20T11:00:00.000Z";
export const AFTER = "2026-12-20T12:00:00.000Z";
const PERSON = "0193f6d2-7c1e-7000-8000-00000000000a";
export const OTHER = "0193f6d2-7c1e-7000-8000-00000000000b";
export const SECRET = "erased@example.com";

let sent = 0;

export const event = (
  distinctId: string,
  receivedAt = BEFORE,
  projectId = 1,
): SentEvent => {
  sent += 1;
  return {
    projectId,
    distinctId,
    receivedAt,
    uuid: `0193f6d2-7c1e-7000-8000-${String(sent).padStart(12, "0")}`,
  };
};

export const deletePerson = (projectId = 1, person = PERSON) =>
  Effect.gen(function* () {
    const into = `insert into basin_erasure
      (project_id, distinct_id, cutoff_received_at, event_cutoffs)
      values (${projectId}, '${SECRET}', '${CUTOFF}',`;
    yield* dialectSql({
      postgres: `${into} array['${CUTOFF}'::timestamptz])`,
      d1: `${into} json_array('${CUTOFF}'))`,
    });
    yield* portableSql(
      `insert into event_deletions (project_id, person_id, created_at)
        values (${projectId}, '${person}', '${CUTOFF}')`,
    );
  });

export const statusOf = (projectId = 1) =>
  Effect.gen(function* () {
    const erasure = yield* EventErasure;
    const rows = yield* erasure.deletions({
      projectId,
      status: "all",
      personId: undefined,
      limit: 10,
      offset: 0,
    });
    return rows.map((row) => row.deleteVerifiedAt !== null);
  });

export const foldAll = (lake: ReturnType<typeof eventLake>) =>
  consumeBasinUncounted().pipe(
    Effect.provideService(FoldAttempts, memoryAttempts()),
    Effect.provideService(EventTables, {
      events: Effect.sync(() => ({
        ...lake.lake,
        load: Effect.succeed(lake.metadata()),
      })),
      identityBuilds: Effect.die("the fold builds no identities"),
    }),
  );

type Lake = Pick<ReturnType<typeof eventLake>, "lake">;

export const step = ({ lake }: Lake) =>
  eraseEvents(LIMITS).pipe(
    Effect.provideService(EventFiles, { open: Effect.succeed(lake) }),
  );

export const sweep = ({ lake }: Lake, age: Duration.Duration = Duration.zero) =>
  Effect.gen(function* () {
    yield* removeLeftovers(yield* (yield* EventErasure).files, age);
  }).pipe(Effect.provideService(EventFiles, { open: Effect.succeed(lake) }));

export const settled = (lake: Lake) =>
  Effect.gen(function* () {
    let last: EraseStep = "more";
    for (let count = 0; last === "more" && count < 200; count += 1) {
      last = yield* step(lake).pipe(
        Effect.catchTag("LakeTableError", () =>
          Effect.succeed("more" as const),
        ),
      );
    }
    return last;
  });

const Rows = Schema.Array(
  Schema.Record(
    Schema.String,
    Schema.NullOr(
      Schema.Union([Schema.String, Schema.Finite, Schema.BigInt, Schema.Date]),
    ),
  ),
);

export const rowsIn = (table: string) =>
  Effect.flatMap(
    portableSql(`select * from ${table}`),
    Schema.decodeUnknownEffect(Rows),
  );

export const slices = Effect.map(rowsIn("event_erasure_files"), (files) =>
  files.filter(({ state }) => String(state).includes('"Slice"')),
);

export const progress = Effect.all({
  run: rowsIn("event_erasure_run"),
  files: rowsIn("event_erasure_files"),
});

type Row = (typeof Rows.Type)[number];

const literal = (value: Row[string]) => {
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  return `'${value instanceof Date ? value.toISOString() : value}'`;
};

const insertAll = (table: string, rows: readonly Row[]) =>
  Effect.gen(function* () {
    yield* portableSql(`delete from ${table}`);
    for (const row of rows) {
      const values = Object.values(row).map((value) => literal(value));
      yield* portableSql(
        `insert into ${table} (${Object.keys(row).join(", ")})
          values (${values.join(", ")})`,
      );
    }
  });

export const restore = ({ run, files }: Effect.Success<typeof progress>) =>
  Effect.andThen(
    insertAll("event_erasure_run", run),
    insertAll("event_erasure_files", files),
  );

export const mixedDay = () => {
  const kept = [
    ...Array.from({ length: 7 }, (_value, index) => event(`user-${index}`)),
    event(SECRET, AFTER),
    event(SECRET, BEFORE, 2),
  ];
  const erased = [event(SECRET), event(SECRET), event(SECRET, CUTOFF)];
  const [first, second, third] = erased;
  const rows = [first, ...kept.slice(0, 4), second, ...kept.slice(4), third];
  return { kept, rows: rows.filter((row) => row !== undefined) };
};

export const uuidsOf = (events: readonly SentEvent[]) =>
  events.map(({ uuid }) => uuid).toSorted();
