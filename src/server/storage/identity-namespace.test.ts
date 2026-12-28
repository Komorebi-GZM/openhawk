import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";

import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import {
  localIdentityCatalog,
  resetIdentityBuilds,
  visibleBuildRows,
} from "../testing/identity-build.ts";
import { scopedEvents } from "./basin-reader.ts";
import {
  IdentityBuildFailed,
  ObjectOutsideIdentityTable,
  sentinelRow,
  writableResolver,
} from "./identity-build.ts";
import { failureText } from "./identity-failures.ts";

beforeAll(() => loadParser());

const BUILD = "0f8fad5b-d9cb-469f-a165-70867728950e";
const policy = {
  distinct_id: null,
  cutoff: null,
  floor: "2000-01-01T00:00:00.000000Z",
  days: 30,
  expired: null,
  incarnation: "v1",
};

const withCatalog = <Value, Failure>(
  body: (
    catalog: ReturnType<typeof localIdentityCatalog>,
  ) => Effect.Effect<Value, Failure>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      resetIdentityBuilds();
      const catalog = localIdentityCatalog();
      catalog.install();
      return catalog;
    }),
    body,
    (catalog) =>
      Effect.sync(() => {
        catalog.uninstall();
      }),
  );

describe("identity publisher namespace", () => {
  it.effect(
    "creates the identity namespace if missing, then its table, idempotently",
    () =>
      withCatalog((catalog) =>
        Effect.gen(function* () {
          expect(catalog.state.namespaces.size).toBe(0);
          const writer = yield* catalog.writer();
          expect([...catalog.state.namespaces]).toEqual(["identity"]);
          expect(catalog.metadata()?.location).toBe(
            "s3://lake/__r2_data_catalog/identity/identity_state",
          );
          yield* catalog.writer();
          expect([...catalog.state.namespaces]).toEqual(["identity"]);
          yield* writer.append([sentinelRow(1, BUILD, 0)]);
          expect(catalog.state.commits).toBe(1);
          expect(visibleBuildRows).toHaveLength(1);
          expect(catalog.state.puts.length).toBeGreaterThan(0);
          for (const path of catalog.state.puts) {
            expect(
              path.startsWith(
                "s3://lake/__r2_data_catalog/identity/identity_state/",
              ),
            ).toBe(true);
          }
          expect(catalog.state.forbidden).toEqual([]);
        }),
      ),
  );

  it.effect.each([
    [
      { "format-version": 1 },
      /^Error: identity_state format version not supported$/u,
    ],
    [{ "current-schema-id": 9 }, /^Error: identity_state schema not found$/u],
    [
      { location: "s3://lake/elsewhere" },
      /^Error: The identity publisher writes only under its table's location, not s3:\/\/lake\/elsewhere\/metadata\/\S+\.avro$/u,
    ],
  ] as const)(
    "fails as IdentityBuildFailed to collect from %j",
    ([change, reason]) =>
      withCatalog((catalog) =>
        Effect.gen(function* () {
          const writer = yield* catalog.writer();
          yield* writer.append([sentinelRow(1, BUILD, 0)]);
          catalog.amend(change);
          const failure = yield* Effect.flip(
            writer.collect(new Set([`1/${BUILD}`])),
          );
          expect(failure).toBeInstanceOf(IdentityBuildFailed);
          expect(failureText(Cause.fail(failure))).toMatch(reason);
          expect(visibleBuildRows).toHaveLength(1);
        }),
      ),
  );

  it.effect("does not work with a token other than the lake's", () =>
    withCatalog((catalog) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(catalog.writer("another-token"));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(catalog.state.namespaces.size).toBe(0);
      }),
    ),
  );

  it("refuses object writes outside the identity table's location", () => {
    const puts: string[] = [];
    const resolver = writableResolver(
      {
        get: () => Promise.resolve(null),
        head: () => Promise.resolve(null),
        put: (key) => {
          puts.push(key);
          return Promise.resolve();
        },
      },
      "lake",
      "s3://lake/__r2_data_catalog/identity/identity_state",
    );
    const write = resolver.writer;
    expect(write).toBeDefined();
    for (const outside of [
      "s3://lake/__r2_data_catalog/openhawk/events/data/x.parquet",
      "s3://lake/__r2_data_catalog/identity/identity_state_evil/data/x.parquet",
      "s3://lake/other.json",
    ]) {
      expect(() => write?.(outside)).toThrow(ObjectOutsideIdentityTable);
    }
    expect(() =>
      write?.(
        "s3://lake/__r2_data_catalog/identity/identity_state/data/x.parquet",
      ),
    ).not.toThrow();
    expect(puts).toEqual([]);
  });

  it("reads join identity.identity_state fully qualified, and user SQL cannot name it", () => {
    const join = scopedEvents(1, [policy], "SELECT person_key FROM events", {
      personKeys: [],
      build: {
        id: BUILD,
        batch: 2,
        rows: 3,
        checksum: 3,
        base: { rows: 1, checksum: 1 },
      },
    });
    expect(join.match(/FROM identity\.identity_state WHERE/gu)).toHaveLength(2);
    expect(join).toContain("FROM openhawk.events_v1 WHERE");
    for (const name of ["identity.identity_state", "identity_state"]) {
      expect(checkLakeQuery(`SELECT * FROM ${name}`)).toBeDefined();
    }
  });
});
