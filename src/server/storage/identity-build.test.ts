import { beforeAll, describe, expect, it } from "@effect/vitest";

import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { r2SqlRejection } from "../../cloud/lake/reads/r2-sql-rules.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import type {
  IdentityBuild,
  IdentityState,
} from "../../identity-log/identity-log.ts";
import { INLINE_THRESHOLD } from "../../identity-log/identity-log.ts";
import { issueQuery } from "../api/basin-events.ts";
import { sessionQuery } from "../api/recording-page.ts";
import { R2_SQL } from "../hawkql/engines/r2-sql.ts";
import {
  BUILD,
  OTHER,
  QUERY,
  buildOf,
  entriesOf,
  fencesOf,
  instantAt,
  loaded,
  pinOf,
  plain,
  policy,
  prng,
  reference,
  world,
} from "../testing/identity-build-db-states.ts";
import { standInLake } from "../testing/identity-build.ts";
import { scopedEvents } from "./basin-reader.ts";
import type { ScopeOptions } from "./basin-scope.ts";
import {
  aliasRows,
  buildProbe,
  probeMatches,
  sentinelRow,
} from "./identity-build.ts";
import { dualPlan } from "./identity-dual.ts";
import type { AliasState } from "./identity-log.ts";
import { joinable } from "./identity-log.ts";
import type { PersonKeyEntry } from "./person-identity.ts";

const probe = (pin: Pick<IdentityBuild, "batch" | "id">) =>
  buildProbe(R2_SQL.tables.identityBuilds, 1, pin);

beforeAll(() => loadParser());

const keyed = (id: string) => ({
  distinctId: id,
  cutoff: null,
  entry: { distinctId: id, key: "k", retired: [] },
});

const pinned = (build: ScopeOptions["build"]) =>
  scopedEvents(1, [policy], QUERY, { personKeys: [], build });

describe("identity build join", () => {
  it("emits only SQL Basin accepts, with no VALUES clause", () => {
    const fences = [
      policy,
      { ...policy, distinct_id: "gone", cutoff: "2026-12-07T12:00:00.123456Z" },
    ];
    const entries: PersonKeyEntry[] = [
      {
        distinctId: "anon",
        key: "user",
        retired: [{ through: "2026-12-07T12:00:00.100000Z", key: "old" }],
      },
    ];
    const pin = { id: BUILD, batch: 0, rows: 3, checksum: 7 };
    const callers = [
      QUERY,
      "SELECT count(*) AS n FROM events",
      issueQuery({}),
      issueQuery({ lower: "2026-12-01T00:00:00.000Z" }, "fp'1"),
      sessionQuery({
        events: ["$pageview", null],
        eventsFrom: "2026-12-01T00:00:00.000Z",
        eventsTo: null,
        now: "2026-12-07T00:00:00.000Z",
        operand: "OR",
      }),
    ];
    const texts = callers.flatMap((query) => [
      scopedEvents(1, fences, query, { personKeys: entries }),
      scopedEvents(1, fences, query, { personKeys: entries, build: pin }),
      scopedEvents(1, fences, query, {
        personKeys: [],
        build: {
          ...pin,
          batch: 3,
          base: { rows: 2, checksum: 5 },
        },
      }),
    ]);
    texts.push(probe(pin), probe({ ...pin, batch: 3 }));
    for (const text of texts) {
      expect(r2SqlRejection(text)).toBeUndefined();
      expect(text.replaceAll(/'(?:[^']|'')*'/gu, "''")).not.toMatch(
        /\bVALUES\b/iu,
      );
    }
    expect(
      r2SqlRejection("SELECT column1 FROM (VALUES (0), (1)) AS openhawk_parts"),
    ).toMatch(/VALUES clause is not supported/u);
    expect(r2SqlRejection("SELECT 'VALUES (1)' AS v")).toBeUndefined();
    const lake = standInLake();
    try {
      expect(() => lake.query("SELECT column1 FROM (VALUES (1))")).toThrow(
        /VALUES clause is not supported/u,
      );
    } finally {
      lake.close();
    }
  });

  it("takes a delta alias's row over the base, even a retraction (NULL key) or a newer fence", () => {
    const rows = [
      ...aliasRows(1, BUILD, 0, keyed("a"), false),
      ...aliasRows(1, BUILD, 0, keyed("b"), false),
      sentinelRow(1, BUILD, 0),
      ...aliasRows(
        1,
        BUILD,
        1,
        { distinctId: "a", cutoff: null, entry: null },
        true,
      ),
      ...aliasRows(
        1,
        BUILD,
        1,
        { ...keyed("b"), cutoff: instantAt(30, 0) },
        true,
      ),
      sentinelRow(1, BUILD, 1),
    ];
    const events = [
      {
        uuid: "00000000-0000-4000-8000-0000000000a1",
        distinct_id: "a",
        received_at: instantAt(10, 0),
      },
      {
        uuid: "00000000-0000-4000-8000-0000000000b1",
        distinct_id: "b",
        received_at: instantAt(10, 0),
      },
    ];
    const lake = loaded(events, rows);
    try {
      const joined = plain(lake.query(pinned(pinOf(lake, 1))));
      expect(joined).toEqual([
        {
          uuid: "00000000-0000-4000-8000-0000000000a1",
          distinct_id: "a",
          person_key: "d:a",
        },
      ]);
    } finally {
      lake.close();
    }
  });

  it("equals the inline read and personKeyOf on 400 random states", () => {
    let joinedBatches = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const current = world(seed);
      const random = prng(seed * 7919);
      const expected = reference(current);
      const delta = new Set(current.ids.filter(() => random() < 0.3));
      const build = buildOf(random, current.states, delta);
      joinedBatches += build.batch > 0 ? 1 : 0;
      const lake = loaded(current.events, build.rows);
      try {
        const inline = plain(
          lake.query(
            scopedEvents(
              1,
              [policy, ...fencesOf(current.states.values())],
              QUERY,
              {
                personKeys: entriesOf(
                  [...current.states.values()].filter(
                    (state) => state.entry !== null,
                  ),
                ),
              },
            ),
          ),
        );
        expect(inline, `inline seed ${String(seed)}`).toEqual(expected);
        const deltaStates = [...current.states.values()].filter((state) =>
          delta.has(state.distinctId),
        );
        const joined = plain(
          lake.query(
            scopedEvents(1, [policy, ...fencesOf(deltaStates)], QUERY, {
              personKeys: entriesOf(deltaStates),
              build: pinOf(lake, build.batch),
            }),
          ),
        );
        expect(joined, `joined seed ${String(seed)}`).toEqual(expected);
        const stale = plain(
          lake.query(
            scopedEvents(1, [policy, ...fencesOf(deltaStates)], QUERY, {
              personKeys: [],
              build: pinOf(lake, build.batch),
            }),
          ),
        );
        expect(stale.map((row) => row.uuid)).toEqual(
          expected.map((row) => row.uuid),
        );
        for (const [index, row] of stale.entries()) {
          if (!delta.has(row.distinct_id)) {
            expect(row.person_key).toBe(expected[index]?.person_key);
          }
        }
      } finally {
        lake.close();
      }
    }
    expect(joinedBatches).toBeGreaterThan(100);
  }, 30_000);

  it("splits generations at the microsecond boundary", () => {
    const id = "edge";
    const state: AliasState = {
      distinctId: id,
      cutoff: "2026-12-07T12:00:00.100000Z",
      entry: {
        distinctId: id,
        key: "live",
        retired: [
          { through: "2026-12-07T12:00:00.122999Z", key: "g0" },
          { through: "2026-12-07T12:00:00.123000Z", key: "g1" },
          { through: "2026-12-07T12:00:00.124001Z", key: "g2" },
        ],
      },
    };
    const events = [".100", ".101", ".122", ".123", ".124", ".125"].map(
      (ms) => ({
        uuid: ms,
        distinct_id: id,
        received_at: `2026-12-07T12:00:00${ms}Z`,
      }),
    );
    const rows = [
      ...aliasRows(1, BUILD, 0, state, false),
      sentinelRow(1, BUILD, 0),
    ];
    const lake = loaded(events, rows);
    try {
      const joined = plain(lake.query(pinned(pinOf(lake, 0))));
      expect(joined.map((row) => [row.uuid, row.person_key])).toEqual([
        [".101", "g0"],
        [".122", "g0"],
        [".123", "g1"],
        [".124", "g2"],
        [".125", "live"],
      ]);
      expect(joined).toEqual(
        reference({ ids: [id], states: new Map([[id, state]]), events }),
      );
    } finally {
      lake.close();
    }
  });

  it("probes the pin and keeps the join SQL small and reserved", () => {
    const state: AliasState = {
      distinctId: "a",
      cutoff: null,
      entry: { distinctId: "a", key: "b", retired: [] },
    };
    const rows = [
      ...aliasRows(1, BUILD, 0, state, false),
      sentinelRow(1, BUILD, 0),
    ];
    const pin = {
      id: BUILD,
      batch: 0,
      rows: rows.length,
      checksum: rows.reduce((sum, row) => sum + row.checksum, 0),
    };
    const lake = loaded([], rows);
    try {
      expect(probeMatches(pin, lake.query(probe(pin)))).toBe(true);
      expect(
        probeMatches({ ...pin, rows: pin.rows + 1 }, lake.query(probe(pin))),
      ).toBe(false);
      expect(probeMatches(pin, lake.query(probe({ ...pin, id: OTHER })))).toBe(
        false,
      );
      lake.db.exec(
        "DELETE FROM identity.identity_state WHERE distinct_id IS NULL",
      );
      expect(probeMatches(pin, lake.query(probe(pin)))).toBe(false);
    } finally {
      lake.close();
    }
    const join = scopedEvents(1, [policy], QUERY, {
      personKeys: [],
      build: {
        id: BUILD,
        batch: 3,
        rows: 1,
        checksum: 1,
        base: { rows: 1, checksum: 1 },
      },
    });
    expect(new TextEncoder().encode(join).length).toBeLessThan(10_000);
    expect(scopedEvents(1, [policy], QUERY, { personKeys: [] })).not.toContain(
      "identity",
    );
    expect(() =>
      dualPlan(1, { id: "x", batch: 0, rows: 1, checksum: 1 }),
    ).toThrow();
    expect(() =>
      dualPlan(0.5, { id: BUILD, batch: 0, rows: 1, checksum: 1 }),
    ).toThrow();
    expect(() =>
      dualPlan(1, { id: BUILD, batch: 2, rows: 1, checksum: 1 }),
    ).toThrow();
    expect(() => probe({ id: BUILD, batch: -1 })).toThrow();
    expect(join).toContain(
      "LEFT JOIN openhawk_identity_base ON base_id = distinct_id",
    );
    expect(join).toContain(
      "LEFT JOIN openhawk_identity_delta ON delta_id = distinct_id",
    );
    expect(checkLakeQuery("SELECT * FROM openhawk_identity")).toBeDefined();
    expect(
      checkLakeQuery(
        "WITH openhawk_identity AS (SELECT 1 AS x) SELECT x FROM openhawk_identity",
      ),
    ).toBeDefined();
    for (const name of [
      "openhawk_identity_base",
      "openhawk_identity_delta",
      "openhawk_identity_proof",
      "openhawk_identity_all",
    ]) {
      expect(checkLakeQuery(`SELECT * FROM ${name}`)).toBeDefined();
      expect(
        checkLakeQuery(`WITH ${name} AS (SELECT 1 AS x) SELECT x FROM ${name}`),
      ).toBeDefined();
    }
    expect(checkLakeQuery("SELECT count(*) FROM events")).toBeUndefined();
  });

  it("joins only past the threshold, once there is a build", () => {
    const state = {
      head: 10,
      erasureEpoch: 0,
      published: 5,
      build: { id: BUILD, batch: 0, rows: 1, checksum: 1 },
      outbox: INLINE_THRESHOLD + 1,
    };
    expect(joinable(state)).toBe(true);
    expect(joinable({ ...state, outbox: INLINE_THRESHOLD })).toBe(false);
    expect(joinable({ ...state, build: undefined })).toBe(false);
    const missing: IdentityState | undefined = undefined;
    expect(joinable(missing)).toBe(false);
  });
});
