import { Effect } from "effect";

import { Fold, FoldStatus } from "../../fold/fold.ts";
import type { FoldPage } from "../../fold/page.ts";
import { consumeBasinUncounted } from "../storage/basin-consumer.ts";
import type { Position } from "../storage/basin-page.ts";
import { EventTables } from "../storage/event-tables.ts";
import { FoldAttempts } from "../storage/fold-attempts.ts";
import type { StreamRecord } from "../storage/stream-record.ts";
import { foldLake, parquetFile } from "./fold-lake.ts";
import { block, stored } from "./fold-records.ts";
import { foldState } from "./fold-state.ts";
import { quietly } from "./logs.ts";
import { addProject } from "./projects.ts";

const ACTORS = ["ann", "bob", "cy", "dee", "eve"];
const START = Date.parse("2026-12-20T10:00:00.000Z");
const FLOOD_SHARE = 0.7;
const RECORDED_PROJECT = 1;
const REFUSALS_TO_FOUR_ROWS = 3;

export const randomFrom = (seed: number) => {
  let state = seed;
  const next = (limit: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % limit;
  };
  return next;
};

const propertiesOf = (event: string, index: number, actor: string) => {
  const special: Readonly<Record<string, object>> = {
    $identify: { $anon_distinct_id: actor, $set: { step: index } },
    $groupidentify: {
      $group_type: `type-${index % 3}`,
      $group_key: actor,
      $group_set: { step: index },
    },
    $exception: {
      $exception_list: [{ type: `Error${index % 4}`, value: "broke" }],
    },
  };
  return (
    special[event] ?? { $set: { [`key-${index % 5}`]: index }, value: index }
  );
};

const NAMES = [
  "click",
  "click",
  "$pageview",
  "$set",
  "$identify",
  "$groupidentify",
  "$exception",
] as const;

export const historyOf = (seed: number, size: number) => {
  const next = randomFrom(seed);
  const actor = () => ACTORS[next(ACTORS.length)] ?? "ann";
  const rows: StreamRecord[] = [];
  for (let index = 0; index < size; index += 1) {
    const at = new Date(START + index * 1000).toISOString();
    const project = next(100) < FLOOD_SHARE * 100 ? 1 : 2 + next(2);
    const again = rows[next(rows.length + 20)];
    if (again !== undefined && next(4) === 0) {
      rows.push(again);
    } else if (project === RECORDED_PROJECT && next(5) === 0) {
      rows.push(block(index, `session-${next(3)}`, actor(), at));
    } else {
      const event = NAMES[next(NAMES.length)] ?? "click";
      rows.push({
        project_id: project,
        kind: "event",
        uuid: `0193f6d2-7c1e-7000-8000-${String(index).padStart(12, "0")}`,
        event,
        distinct_id: actor(),
        properties: JSON.stringify(propertiesOf(event, index, actor())),
        timestamp: at,
        received_at: at,
        request_index: index,
        session_id: null,
      });
    }
  }
  return rows;
};

const fileOf = (rows: readonly StreamRecord[]) => {
  const column =
    <Value>(read: (row: StreamRecord) => Value) =>
    (index: number) => {
      const row = rows[index];
      return row === undefined ? null : read(row);
    };
  return parquetFile(rows.length, {
    uuid: column((row) => row.uuid),
    distinct_id: column((row) => row.distinct_id),
    event: column((row) => row.event),
    kind: column((row) => row.kind),
    project_id: column((row) => BigInt(row.project_id)),
    request_index: column((row) => BigInt(row.request_index)),
    timestamp: column((row) => new Date(row.timestamp)),
    received_at: column((row) => new Date(row.received_at)),
    properties: column((row) => row.properties),
    session_id: column((row) => row.session_id),
  });
};

export const lakeOf = (snapshots: readonly (readonly StreamRecord[])[]) =>
  Effect.promise(() => foldLake(snapshots.map((rows) => [fileOf(rows)])));

type Lake = Pick<
  Effect.Success<ReturnType<typeof lakeOf>>,
  "metadata" | "table"
>;
export type Fate = "done" | "stopped before" | "stopped after";

const fourRowsFrom = (position: Effect.Effect<Position | null>) => ({
  last: Effect.map(position, (cursor) => ({
    cursor,
    stops: 0,
    refusals: REFUSALS_TO_FOUR_ROWS,
    running: false,
  })),
  save: () => Effect.void,
});

export const foldRun = (
  { table, metadata }: Lake,
  pages: number,
  fate: (page: FoldPage) => Fate = () => "done",
) =>
  Effect.gen(function* () {
    const fold = yield* Fold;
    const status = yield* FoldStatus;
    const positions = Effect.orDie(status.positions);
    return yield* consumeBasinUncounted({ pages }).pipe(
      Effect.map((summary) => summary.status),
      Effect.catchDefect(() => Effect.succeed("stopped")),
      Effect.provideService(Fold, {
        ...fold,
        applyPage: (page) => {
          const now = fate(page);
          if (now === "stopped before") {
            return Effect.die(now);
          }
          return now === "done"
            ? fold.applyPage(page)
            : Effect.andThen(fold.applyPage(page), Effect.die(now));
        },
      }),
      Effect.provideService(FoldAttempts, {
        ...fourRowsFrom(Effect.map(positions, ({ cursor }) => cursor)),
        ofLane: (projectId) => ({
          ...fourRowsFrom(
            Effect.map(
              positions,
              ({ lanes }) =>
                lanes.find((lane) => lane.projectId === projectId)?.position ??
                null,
            ),
          ),
          forget: Effect.void,
        }),
      }),
      Effect.provideService(EventTables, {
        events: Effect.succeed({ ...table, load: Effect.succeed(metadata) }),
        identityBuilds: Effect.die("the fold builds no identities"),
      }),
      quietly,
    );
  });

export const openLanes = Effect.gen(function* () {
  const { lanes } = yield* (yield* FoldStatus).positions;
  return lanes
    .map(({ projectId }) => projectId)
    .toSorted((left, right) => left - right);
});

const MOST_RUNS = 2000;

export const untilFolded = (
  lake: Lake,
  pages: () => number,
  fate?: (page: FoldPage) => Fate,
) =>
  Effect.gen(function* () {
    for (let run = 1; run <= MOST_RUNS; run += 1) {
      const status = yield* foldRun(lake, pages(), fate);
      if (
        status === "caught up to pinned snapshot" &&
        (yield* openLanes).length === 0
      ) {
        return run;
      }
    }
    return yield* Effect.die("the fold never caught up");
  });

export const threeProjects = Effect.gen(function* () {
  for (const token of ["phc_flood", "phc_small", "phc_other"]) {
    yield* addProject(token);
  }
});

export const foldedState = Effect.map(
  foldState(START),
  ({ basin_cursor: _cursor, ...tables }) => tables,
);

const SENT = new Date(START).toISOString();
export const FLOOD = 1;
export const SMALL = 2;
export const strictly = () => 1;

export const counted = stored(
  "select project_id as project, sum(count) as count from event_counts group by project_id order by project_id",
);

export const numbers = (rows: readonly Record<string, unknown>[]) =>
  rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([name, value]) => [name, Number(value)]),
    ),
  );

export const clickAt = (index: number, project = FLOOD): StreamRecord => ({
  project_id: project,
  kind: "event",
  uuid: `0193f6d2-7c1e-7000-8${project}00-${String(index).padStart(12, "0")}`,
  event: "click",
  distinct_id: `visitor-${index % 9}`,
  properties: "{}",
  timestamp: SENT,
  received_at: SENT,
  request_index: index,
  session_id: null,
});

export const flood = (count: number, start = 0) =>
  Array.from({ length: count }, (_item, index) => clickAt(start + index));

export const small = (index: number) => clickAt(index, SMALL);
