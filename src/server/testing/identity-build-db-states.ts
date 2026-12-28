import { LAKE_EVENTS } from "../../cloud/lake/lake.ts";
import { distinctIdKey } from "../../persons/person-key.ts";
import type { IdentityBuildRow } from "../storage/identity-build.ts";
import {
  IDENTITY_BUILD_RELATION,
  aliasRows,
  buildProbe,
  sentinelRow,
} from "../storage/identity-build.ts";
import type { AliasState } from "../storage/identity-log.ts";
import type { PersonKeyEntry } from "../storage/person-identity.ts";
import { insertBuildRows, standInLake } from "./identity-build.ts";
import { personKeyOf } from "./person-key.ts";

export const BUILD = "0f8fad5b-d9cb-469f-a165-70867728950e";
export const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const T0 = Date.parse("2026-12-07T12:00:00.000Z");
export const policy = {
  distinct_id: null,
  cutoff: null,
  floor: "2000-01-01T00:00:00.000000Z",
  days: 30,
  expired: null,
  incarnation: "v1",
};
export const QUERY =
  "SELECT uuid, distinct_id, person_key FROM events ORDER BY uuid";

export const prng = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const fractionOf = (offset: -1 | 0 | 1) => {
  if (offset < 0) {
    return "999";
  }
  return offset === 0 ? "000" : "001";
};
export const instantAt = (tick: number, offset: -1 | 0 | 1) => {
  const ms = T0 + tick * 7 + (offset < 0 ? -1 : 0);
  const fraction = fractionOf(offset);
  return `${new Date(ms).toISOString().slice(0, 23)}${fraction}Z`;
};

export interface World {
  readonly ids: readonly string[];
  readonly states: ReadonlyMap<string, AliasState>;
  readonly events: readonly {
    uuid: string;
    distinct_id: string;
    received_at: string;
  }[];
}

const randomState = (
  random: () => number,
  id: string,
  ids: readonly string[],
): AliasState => {
  const pick = <Value>(values: readonly Value[]): Value => {
    const value = values[Math.floor(random() * values.length)];
    if (value === undefined) {
      throw new Error("pick from no values");
    }
    return value;
  };
  const roll = random();
  const cutoff =
    random() < 0.3
      ? instantAt(Math.floor(random() * 20), pick([-1, 0, 1] as const))
      : null;
  if (roll < 0.25) {
    return { distinctId: id, entry: null, cutoff };
  }
  const generations = Math.floor(random() * 4);
  const ticks = [
    ...new Set(
      Array.from({ length: generations }, () => Math.floor(random() * 20)),
    ),
  ].toSorted((left, right) => left - right);
  const retired = ticks.map((tick, index) => ({
    through: instantAt(tick, pick([-1, 0, 1] as const)),
    key: pick([pick(ids), id, `p-${id}-${String(index)}`]),
  }));
  const key = pick([pick(ids), `p-${id}-live`, pick(ids)]);
  const entry: PersonKeyEntry = { distinctId: id, key, retired };
  return { distinctId: id, entry, cutoff };
};

export const world = (seed: number): World => {
  const random = prng(seed);
  const count = 3 + Math.floor(random() * 14);
  const ids = Array.from(
    { length: count },
    (_entry, index) => `d${String(index)}'x`,
  );
  const states = new Map(
    ids.map((id) => [id, randomState(random, id, ids)] as const),
  );
  const events = [];
  for (const id of [...ids, "never-seen"]) {
    for (let tick = -1; tick <= 21; tick += 1) {
      if (random() < 0.5) {
        const ms = T0 + tick * 7 + Math.floor(random() * 3) - 1;
        events.push({
          uuid: `${id}-${String(tick)}-${String(events.length)}`,
          distinct_id: id,
          received_at: new Date(ms).toISOString(),
        });
      }
    }
  }
  return { ids, states, events };
};

export const reference = ({ states, events }: World) => {
  const entries = new Map<string, PersonKeyEntry>();
  for (const [id, state] of states) {
    if (state.entry !== null) {
      entries.set(id, state.entry);
    }
  }
  return events
    .filter((event) => {
      const cutoff = states.get(event.distinct_id)?.cutoff ?? null;
      return (
        cutoff === null || `${event.received_at.slice(0, 23)}000Z` > cutoff
      );
    })
    .map((event) => ({
      uuid: event.uuid,
      distinct_id: event.distinct_id,
      person_key: personKeyOf(entries, event.distinct_id, event.received_at),
    }))
    .toSorted((left, right) => (left.uuid < right.uuid ? -1 : 1));
};

export const fencesOf = (states: Iterable<AliasState>) =>
  [...states]
    .flatMap((state) =>
      state.cutoff === null
        ? []
        : [{ ...policy, distinct_id: state.distinctId, cutoff: state.cutoff }],
    )
    .toSorted((left, right) => (left.distinct_id < right.distinct_id ? -1 : 1));

export const entriesOf = (states: Iterable<AliasState>) =>
  [...states].map(
    (state) =>
      state.entry ?? {
        distinctId: state.distinctId,
        key: distinctIdKey(state.distinctId),
        retired: [],
      },
  );

const olderCutoff = (cutoff: string | null, earlier: number) => {
  if (cutoff === null || earlier < 0.33) {
    return null;
  }
  return earlier < 0.66 ? cutoff : instantAt(-5, 0);
};

const olderState = (
  random: () => number,
  state: AliasState,
): AliasState | undefined => {
  const roll = random();
  if (roll < 0.2) {
    return undefined;
  }
  const cutoff = olderCutoff(state.cutoff, random());
  if (roll < 0.4 || state.entry === null) {
    return { distinctId: state.distinctId, entry: null, cutoff };
  }
  return {
    distinctId: state.distinctId,
    cutoff,
    entry: {
      distinctId: state.distinctId,
      key: `stale-${state.distinctId}`,
      retired: state.entry.retired.slice(
        0,
        Math.floor(random() * (state.entry.retired.length + 1)),
      ),
    },
  };
};

export const buildOf = (
  random: () => number,
  states: ReadonlyMap<string, AliasState>,
  delta: ReadonlySet<string>,
) => {
  const batches = random() < 0.4 ? 0 : 1 + Math.floor(random() * 3);
  const rows: IdentityBuildRow[] = [];
  for (const [id, state] of states) {
    const shown = delta.has(id) ? olderState(random, state) : state;
    const last = Math.floor(random() * (batches + 1));
    for (let batch = 0; batch <= last; batch += 1) {
      const target = batch === last ? shown : olderState(random, state);
      if (target === undefined) {
        continue;
      }
      rows.push(...aliasRows(1, BUILD, batch, target, batch > 0));
    }
  }
  for (let batch = 0; batch <= batches; batch += 1) {
    rows.push(sentinelRow(1, BUILD, batch));
  }
  rows.push(
    ...aliasRows(
      2,
      BUILD,
      0,
      {
        distinctId: "d0'x",
        entry: { distinctId: "d0'x", key: "other-project", retired: [] },
        cutoff: instantAt(30, 0),
      },
      false,
    ),
    ...aliasRows(
      1,
      OTHER,
      0,
      {
        distinctId: "d1'x",
        entry: { distinctId: "d1'x", key: "other-build", retired: [] },
        cutoff: instantAt(30, 0),
      },
      false,
    ),
  );
  return { rows, batch: batches };
};

export const loaded = (
  events: World["events"],
  rows: readonly IdentityBuildRow[],
) => {
  const lake = standInLake();
  const insert = lake.db.prepare(
    `INSERT INTO ${LAKE_EVENTS} (project_id, uuid, event, distinct_id, properties, timestamp, received_at, session_id, fingerprint, kind, request_index) VALUES (1, ?, 'e', ?, '{}', ?, ?, NULL, NULL, 'event', 0)`,
  );
  for (const event of events) {
    insert.run(
      event.uuid,
      event.distinct_id,
      event.received_at,
      event.received_at,
    );
  }
  insertBuildRows(lake.db, rows);
  return lake;
};

export const plain = (rows: readonly Record<string, unknown>[]) =>
  rows.map((row) => ({
    uuid: String(row["uuid"]),
    distinct_id: String(row["distinct_id"]),
    person_key: String(row["person_key"]),
  }));

export const pinOf = (lake: ReturnType<typeof standInLake>, batch: number) => {
  const [totals] = lake.query(
    buildProbe(IDENTITY_BUILD_RELATION, 1, { id: BUILD, batch }),
  );
  return {
    id: BUILD,
    batch,
    rows: Number(totals?.["build_rows"]),
    checksum: Number(totals?.["build_checksum"] ?? 0),
    base: (() => {
      const [base] = lake.query(
        buildProbe(IDENTITY_BUILD_RELATION, 1, { id: BUILD, batch: 0 }),
      );
      return {
        rows: Number(base?.["build_rows"]),
        checksum: Number(base?.["build_checksum"] ?? 0),
      };
    })(),
  };
};
