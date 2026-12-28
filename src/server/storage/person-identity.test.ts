import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Digest } from "effect/crypto";

import { template } from "../../client/panels/testing.ts";
import { missingPerson } from "../api/recording-metadata.ts";
import { compiled } from "../hawkql/compile/testing.ts";
import { uuid5, uuid5WebCrypto } from "../lib/uuid5.ts";
import { personKeyOf } from "../testing/person-key.ts";
import { personKeySql, scopedEvents, usesPersonKey } from "./basin-reader.ts";
import { scopedAs } from "./basin-scope.ts";
import type { PersonKeyEntry } from "./person-identity.ts";
import {
  PERSON_UUIDV5_NAMESPACE,
  personName,
  personUuid,
} from "./person-identity.ts";

const fence = {
  floor: "2026-01-01T00:00:00.000000Z",
  days: 30,
  expired: null,
  incarnation: "v1",
  distinct_id: null,
  cutoff: null,
};

describe("deterministic persons.id", () => {
  it.effect(
    "generation 0 equals the existing PostHog-style missingPerson uuid",
    () =>
      Effect.gen(function* test() {
        const id = yield* personUuid(1, "user-1", 0);
        expect(id).toBe("6931a681-6e90-500d-8294-14582dcc2e3f");
        expect((yield* missingPerson(1, "user-1")).uuid).toBe(id);
        expect((yield* missingPerson(1, "user-1", 2)).uuid).toBe(
          yield* personUuid(1, "user-1", 2),
        );
      }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it.effect("differs by project, root and generation, never by batch", () =>
    Effect.gen(function* test() {
      const ids = [
        yield* personUuid(1, "same", 0),
        yield* personUuid(2, "same", 0),
        yield* personUuid(1, "same", 1),
        yield* personUuid(1, "same", 2),
        yield* personUuid(1, "other", 0),
      ];
      expect(new Set(ids).size).toBe(ids.length);
      expect(yield* personUuid(1, "same", 1)).toBe(ids[2]);
      for (const id of ids) {
        expect(id).toMatch(
          /^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
        );
      }
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );

  it("never maps two (root, generation) pairs to one name", () => {
    expect(() => personName(1, "a\u00001", 0)).toThrow();
    expect(personName(1, "a:1", 0)).not.toBe(personName(1, "a", 1));
    expect(personName(1, "a", 0)).toBe("1:a");
    expect(() => personName(1, "a", -1)).toThrow();
    expect(() => personName(1.5, "a", 0)).toThrow();
  });

  it.effect("mints the same uuid with or without the Digest service", () =>
    Effect.gen(function* test() {
      for (const name of ["1:a", "7:😀", "1:a\u00003", ""]) {
        expect(yield* uuid5WebCrypto(PERSON_UUIDV5_NAMESPACE, name)).toBe(
          yield* uuid5(PERSON_UUIDV5_NAMESPACE, name),
        );
      }
      expect(
        yield* uuid5WebCrypto(
          "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
          "python.org",
        ),
      ).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
});

const T0 = "2026-12-07T12:00:00.000000Z";
const T1 = "2026-12-08T12:00:00.000000Z";
const T2 = "2026-12-09T12:00:00.000000Z";
const THROUGH = [T0, T1, T2];
const entriesOf = (count: number): PersonKeyEntry[] =>
  Array.from({ length: count }, (_item, index) => {
    const id = `id-${String(index).padStart(4, "0")}`;
    const distinctId = index % 7 === 0 ? `It's ${id}` : id;
    return {
      distinctId,
      key: index % 3 === 0 ? `root-${index % 11}` : `uuid-${index}`,
      retired: THROUGH.slice(0, index % 4).map((through, generation) => ({
        through,
        key: generation === 0 ? distinctId : `gen-${generation}-${index}`,
      })),
    };
  });

const evaluate = (
  sqlKey: string,
  events: readonly { distinct_id: string; received_at: string }[],
) => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE e(distinct_id TEXT, received_at TEXT, n INTEGER)");
    const insert = db.prepare("INSERT INTO e VALUES (?, ?, ?)");
    for (const [index, row] of events.entries()) {
      insert.run(row.distinct_id, row.received_at, index);
    }
    const literal = sqlKey.replaceAll(
      /CAST\((?<literal>'[^']*') AS TIMESTAMP\)/gu,
      "$<literal>",
    );
    return db
      .prepare(`SELECT ${literal} AS person_key FROM e ORDER BY n`)
      .all()
      .map((row) => row["person_key"]);
  } finally {
    db.close();
  }
};

describe("a person's key", () => {
  it("resolves overrides, retired history and unknown ids alike in SQL and JS", () => {
    for (const size of [0, 1, 64, 65, 300]) {
      const entries = entriesOf(size);
      const byId = new Map(entries.map((entry) => [entry.distinctId, entry]));
      const events = [
        ...entries.flatMap((entry) =>
          [
            "2026-12-06T00:00:00.000000Z",
            T0,
            "2026-12-07T12:00:00.000001Z",
            T1,
            "2026-12-08T12:00:00.000001Z",
            T2,
            "2026-12-09T12:00:00.000001Z",
          ].map((received_at) => ({
            distinct_id: entry.distinctId,
            received_at,
          })),
        ),
        { distinct_id: "never-merged", received_at: T0 },
        { distinct_id: "It's never", received_at: T0 },
      ];
      expect(evaluate(personKeySql(entries), events)).toEqual(
        events.map((row) =>
          personKeyOf(byId, row.distinct_id, row.received_at),
        ),
      );
    }
  });

  it("keys each retired generation apart and later events to the live key", () => {
    const entries = new Map([
      [
        "u",
        {
          distinctId: "u",
          key: "gen-3",
          retired: [
            { through: T0, key: "u" },
            { through: T1, key: "gen-1" },
            { through: T2, key: "gen-2" },
          ],
        },
      ],
    ]);
    expect(personKeyOf(entries, "u", T0)).toBe("u");
    expect(personKeyOf(entries, "u", "2026-12-07T12:00:01.000Z")).toBe("gen-1");
    expect(personKeyOf(entries, "u", T1)).toBe("gen-1");
    expect(personKeyOf(entries, "u", "2026-12-09T00:00:00.000Z")).toBe("gen-2");
    expect(personKeyOf(entries, "u", "2026-12-09T12:00:00.000001Z")).toBe(
      "gen-3",
    );
    expect(personKeyOf(entries, "x", T0)).toBe("d:x");
  });

  it("adds person_key only to a query that names it", () => {
    expect(usesPersonKey("select count(distinct PERSON_KEY) from events")).toBe(
      true,
    );
    expect(usesPersonKey("select person_keys from events")).toBe(false);
    const plain = scopedEvents(1, [fence], "select * from events");
    expect(plain).not.toContain("person_key");
    const keyed = scopedEvents(
      1,
      [fence],
      "select count(distinct person_key) from events",
      { personKeys: [{ distinctId: "anon", key: "user", retired: [] }] },
    );
    expect(keyed).toContain(
      "CASE distinct_id WHEN 'anon' THEN 'user' ELSE concat('d:', distinct_id) END AS person_key",
    );
    expect(() =>
      scopedEvents(1, [fence], "select person_key from events"),
    ).toThrow("Missing person overrides");
    expect(
      scopedEvents(1, [fence], "select person_key from events", {
        personKeys: [],
      }),
    ).toContain("concat('d:', distinct_id) AS person_key");
  });

  it("fails closed when the overrides exceed the Basin SQL size limit", () => {
    const many = Array.from({ length: 20_000 }, (_item, index) => ({
      distinctId: `anonymous-${String(index).padStart(30, "0")}`,
      key: `identified-${index}@example.com`,
      retired: [],
    }));
    expect(() =>
      scopedEvents(1, [fence], "select person_key from events", {
        personKeys: many,
      }),
    ).toThrow("Scoped SQL exceeds Basin limit");
  });

  it("counts unique users by person_key, a column the Basin relation has", () => {
    const built = template("unique-users").build({ days: 30 });
    const query =
      built.kind === "DataVisualizationNode"
        ? built.source.query.replace("{filters}", "true")
        : undefined;
    expect(query).toContain("count(distinct person_id)");
    const { sql } = compiled(query ?? "");
    expect(sql).toContain('count(DISTINCT "t1"."person_key")');
    const scoped = scopedAs("openhawk_scoped_events")(1, [fence], sql, {
      personKeys: [],
    });
    expect(scoped).toContain("concat('d:', distinct_id) AS person_key");
  });
});
