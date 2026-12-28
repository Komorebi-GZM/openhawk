import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { r2CatalogUpkeep } from "../../stacks/cloudflare/lake-upkeep.ts";
import {
  caughtUp,
  cloudDefaults,
  cloudflare,
  eventsOf,
  identityMaintained,
  identityOf,
  lake,
  maintain,
  maintained,
  merge,
  off,
} from "../testing/cloudflare-catalog.ts";
import { capturedLogs } from "../testing/logs.ts";
import { EXPIRATION_GUARD, ensureLakeMaintenance } from "./lake-maintenance.ts";

describe("lake maintenance", () => {
  it.effect(
    "brings a new lake to bounded maintenance, with the identity table expiring but never compacted",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        expect(account.credential).toBe("basin-token");
        expect(account.catalog).toEqual(maintained);
        expect(eventsOf(account)).toEqual(maintained);
        expect(identityOf(account)).toMatchObject(identityMaintained);
      }),
  );

  it.effect(
    "turns the catalog on from all off, then turns compaction on the identity table back off",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.catalog = {
          compaction: { state: "disabled" },
          snapshot_expiration: { state: "disabled" },
        };
        for (const name of account.tables.keys()) {
          account.tables.set(name, {
            compaction: { state: "disabled" },
            snapshot_expiration: { state: "disabled" },
          });
        }
        yield* maintain(account);
        expect(account.catalog).toEqual(maintained);
        expect(eventsOf(account)).toEqual(maintained);
        expect(identityOf(account)).toMatchObject(identityMaintained);
      }),
  );

  it.effect("writes only the credential once the lake is maintained", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      yield* maintain(account);
      account.writes = 0;
      account.credential = undefined;
      yield* maintain(account);
      expect(account.writes).toBe(1);
      expect(account.credential).toBe("basin-token");
    }),
  );

  it.effect("puts back values someone changed", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      yield* maintain(account);
      account.catalog = merge(account.catalog, {
        snapshot_expiration: {
          state: "enabled",
          max_snapshot_age: "1h",
          min_snapshots_to_keep: 5,
        },
      });
      account.tables.set("openhawk.events_v1", {
        compaction: { state: "enabled", target_size_mb: "512" },
        snapshot_expiration: {
          state: "enabled",
          max_snapshot_age: "1h",
          min_snapshots_to_keep: 5,
        },
      });
      account.tables.set("identity.identity_state", {
        compaction: { state: "enabled", target_size_mb: "128" },
        snapshot_expiration: {
          state: "enabled",
          max_snapshot_age: "30d",
          min_snapshots_to_keep: 5000,
        },
      });
      yield* maintain(account);
      expect(account.catalog).toEqual(maintained);
      expect(eventsOf(account)).toEqual(maintained);
      expect(identityOf(account)).toMatchObject(identityMaintained);
    }),
  );

  it.effect(
    "sets the identity table again when Cloudflare reports a state it does not name",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.tables.set("identity.identity_state", {
          compaction: { state: "pending" },
          snapshot_expiration: { state: "disabled" },
        });
        yield* maintain(account);
        expect(identityOf(account)).toMatchObject(identityMaintained);
      }),
  );

  it.effect.each([
    [
      "an age in hours",
      {
        compaction: { state: "enabled", target_size_mb: "128" },
        snapshot_expiration: {
          state: "enabled",
          max_snapshot_age: "72h",
          min_snapshots_to_keep: 1,
        },
      },
    ],
    [
      "a size with a leading zero",
      {
        compaction: { state: "enabled", target_size_mb: "0128" },
        snapshot_expiration: {
          state: "enabled",
          max_snapshot_age: "7d",
          min_snapshots_to_keep: 1,
        },
      },
    ],
  ] as const)(
    "rewrites an events table that Cloudflare reports with %s",
    ([, config]) =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.tables.set("openhawk.events_v1", config);
        yield* maintain(account);
        expect(eventsOf(account)).toEqual(maintained);
      }),
  );

  it.effect(
    "turns expiration on for an identity table whose expiration is turned off",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.tables.set("identity.identity_state", {
          compaction: { state: "disabled", target_size_mb: "128" },
          snapshot_expiration: { state: "disabled" },
        });
        yield* maintain(account);
        expect(identityOf(account)).toMatchObject(identityMaintained);
      }),
  );

  it.effect(
    "repairs the events table even when Cloudflare never answers the identity table's expiration",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.tables.set("openhawk.events_v1", {
          compaction: { state: "enabled", target_size_mb: "512" },
          snapshot_expiration: maintained.snapshot_expiration,
        });
        account.tables.set("identity.identity_state", {
          compaction: { state: "disabled", target_size_mb: "128" },
          snapshot_expiration: { state: "disabled" },
        });
        account.stall.add(
          "POST /namespaces/identity/tables/identity_state/maintenance-configs",
        );
        const run = yield* Effect.forkChild(maintain(account));
        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(run);
        expect(eventsOf(account)).toEqual(maintained);
      }),
  );

  it.effect(
    "sets the catalog when a lake with a credential has no tables",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.credential = "basin-token";
        account.tables.clear();
        yield* maintain(account);
        expect(account.catalog).toEqual(maintained);
        expect(account.tables.size).toBe(0);
      }),
  );

  it.effect("replaces a stored credential with the current token", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      account.credential = "revoked-token";
      yield* maintain(account);
      expect(account.credential).toBe("basin-token");
    }),
  );

  it.effect(
    "applies what it can when Cloudflare refuses a step, says why, and never shows the token",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.credential = "revoked-token";
        account.refuse.add("POST /credential");
        account.refuse.add("POST /maintenance-configs");
        const logs = capturedLogs();
        yield* logs.capture(maintain(account));
        expect(account.credential).toBe("revoked-token");
        expect(account.catalog.snapshot_expiration?.state).toBe("disabled");
        expect(identityOf(account)).toMatchObject({ compaction: off });
        const logged = logs.lines.join("\n");
        expect(logged).toContain(
          "store the catalog credential: Cloudflare answered 500",
        );
        expect(logged).toContain(
          "set the lake catalog: Cloudflare answered 500",
        );
        expect(logged).not.toContain("basin-token");
      }),
  );

  it.effect("writes nothing with a token Cloudflare refuses", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      yield* Effect.flatMap(
        r2CatalogUpkeep({ ...lake, token: "revoked" }),
        (upkeep) => ensureLakeMaintenance(upkeep, caughtUp, EXPIRATION_GUARD),
      ).pipe(Effect.provide(cloudflare(account)));
      expect(account.writes).toBe(0);
    }),
  );

  it.effect("says so when Cloudflare finds no catalog for the lake", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      const logs = capturedLogs();
      yield* logs.capture(
        Effect.flatMap(
          r2CatalogUpkeep({
            ...lake,
            catalog: { ...lake.catalog, accountId: "else" },
          }),
          (upkeep) => ensureLakeMaintenance(upkeep, caughtUp, EXPIRATION_GUARD),
        ).pipe(Effect.provide(cloudflare(account))),
      );
      expect(account.writes).toBe(0);
      const logged = logs.lines.join("\n");
      expect(logged).toContain(
        "read the lake catalog: Cloudflare answered 404",
      );
      expect(logged).toContain("set the lake catalog: Cloudflare answered 404");
      expect(logged).toContain("the catalog credential is not stored");
    }),
  );

  it.effect("gives up after 20 seconds when Cloudflare does not answer", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      account.stalled = true;
      const logs = capturedLogs();
      const run = yield* Effect.forkChild(logs.capture(maintain(account)));
      yield* TestClock.adjust("20 seconds");
      yield* Fiber.join(run);
      expect(logs.lines.join("\n")).toContain(
        "Cloudflare did not answer within 20 seconds",
      );
    }),
  );
});
