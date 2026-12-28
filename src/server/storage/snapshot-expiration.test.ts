import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import type { Account } from "../testing/cloudflare-catalog.ts";
import {
  behind,
  cloudDefaults,
  eventsOf,
  identityMaintained,
  identityOf,
  maintain,
  maintained,
  off,
  turnCatalogExpirationOn,
} from "../testing/cloudflare-catalog.ts";
import { capturedLogs } from "../testing/logs.ts";

const expirationOf = (account: Account) =>
  eventsOf(account)?.snapshot_expiration?.state;

const held = {
  ...maintained,
  snapshot_expiration: { ...maintained.snapshot_expiration, state: "disabled" },
};

describe("snapshot expiration on the events table", () => {
  it.effect(
    "expires after 7 days, keeping only the current snapshot, while the fold is caught up",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account, behind(11));
        expect(eventsOf(account)).toEqual({
          compaction: { state: "enabled", target_size_mb: "128" },
          snapshot_expiration: {
            state: "enabled",
            max_snapshot_age: "7d",
            min_snapshots_to_keep: 1,
          },
        });
      }),
  );

  it.effect(
    "turns expiration off on the catalog and the events table, once the fold is over a day behind",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        const logs = capturedLogs();
        yield* logs.capture(maintain(account, behind(25)));
        expect(eventsOf(account)?.compaction).toEqual({
          state: "enabled",
          target_size_mb: "128",
        });
        expect(expirationOf(account)).toBe("disabled");
        expect(account.catalog).toEqual(held);
        expect(identityOf(account)).toMatchObject(identityMaintained);
        expect(logs.lines.join("\n")).toContain(
          "holding snapshot expiration off on the lake catalog: the oldest unfolded snapshot is 1d 1h old",
        );
      }),
  );

  it.effect(
    "keeps expiration off for a fold that has been stopped for longer than the 7-day age",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.eventsExpiration = [];
        for (const days of [2, 7, 8, 30]) {
          yield* maintain(account, behind(days * 24));
          expect(expirationOf(account)).toBe("disabled");
          expect(account.catalog).toEqual(held);
        }
        expect(account.eventsExpiration).not.toContain("enabled");
        yield* maintain(account, behind(1));
        expect(account.catalog).toEqual(maintained);
        expect(eventsOf(account)).toEqual(maintained);
      }),
  );

  it.effect(
    "keeps expiration off from when a project that floods is over 5 days behind until it is under 4",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        const states: (string | undefined)[] = [];
        for (const days of [4.9, 5.1, 4.5, 3.9, 4.5]) {
          yield* maintain(account, behind(1, days * 24));
          states.push(expirationOf(account));
        }
        expect(states).toEqual([
          "enabled",
          "disabled",
          "disabled",
          "enabled",
          "enabled",
        ]);
      }),
  );

  it.effect("turns expiration off when the fold lag can't be read", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      yield* maintain(account);
      const logs = capturedLogs();
      yield* logs.capture(
        maintain(account, {
          kind: "unread",
          reason: "cursor read failed with basin-token",
        }),
      );
      expect(expirationOf(account)).toBe("disabled");
      const logged = logs.lines.join("\n");
      expect(logged).toContain("the fold lag could not be read");
      expect(logged).not.toContain("basin-token");
    }),
  );

  it.effect(
    "never turns expiration on for a new lake whose fold lag can't be read",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.catalog = {
          compaction: { state: "disabled" },
          snapshot_expiration: { state: "disabled" },
        };
        yield* maintain(account, { kind: "unread", reason: "no cursor" });
        expect(account.catalog).toEqual(held);
        expect(identityOf(account)).toMatchObject({ compaction: off });
        expect(account.eventsExpiration).not.toContain("enabled");
        expect(expirationOf(account)).toBe("disabled");
      }),
  );

  it.effect(
    "keeps expiration off across ticks until the fold is under 12 hours behind",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        const states: (string | undefined)[] = [];
        for (const hours of [30, 23, 18, 12.5, 11.9, 18]) {
          yield* maintain(account, behind(hours));
          states.push(expirationOf(account));
          expect(account.catalog.snapshot_expiration?.state).toBe(
            expirationOf(account),
          );
        }
        expect(states).toEqual([
          "disabled",
          "disabled",
          "disabled",
          "disabled",
          "enabled",
          "enabled",
        ]);
        expect(eventsOf(account)?.snapshot_expiration).toEqual({
          state: "enabled",
          max_snapshot_age: "7d",
          min_snapshots_to_keep: 1,
        });
      }),
  );

  it.effect(
    "keeps catalog expiration off while behind when someone turned it off, and turns both on once caught up",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        yield* maintain(account, behind(30));
        account.catalog = {
          compaction: { state: "disabled" },
          snapshot_expiration: { state: "disabled" },
        };
        account.eventsExpiration = [];
        yield* maintain(account, behind(18));
        yield* maintain(account, { kind: "unread", reason: "no cursor" });
        expect(account.eventsExpiration).not.toContain("enabled");
        expect(account.catalog.snapshot_expiration?.state).toBe("disabled");
        yield* maintain(account, behind(1));
        expect(account.catalog).toEqual(maintained);
        expect(eventsOf(account)).toEqual(maintained);
        expect(identityOf(account)).toMatchObject(identityMaintained);
      }),
  );
});

describe("snapshot expiration when Cloudflare fails", () => {
  it.effect(
    "keeps expiration off while behind when Cloudflare refuses the events table write",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        yield* maintain(account, behind(30));
        account.catalog = {
          compaction: { state: "disabled" },
          snapshot_expiration: { state: "disabled" },
        };
        account.refuse.add(
          "POST /namespaces/openhawk/tables/events_v1/maintenance-configs",
        );
        account.eventsExpiration = [];
        yield* maintain(account, { kind: "unread", reason: "no cursor" });
        expect(account.eventsExpiration).not.toContain("enabled");
      }),
  );

  it.effect(
    "turns expiration off even when Cloudflare refuses to turn compaction on",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.catalog = {
          compaction: { state: "disabled" },
          snapshot_expiration: { state: "disabled" },
        };
        account.tables.set("openhawk.events_v1", {
          compaction: { state: "disabled" },
          snapshot_expiration: {
            state: "enabled",
            max_snapshot_age: "7d",
            min_snapshots_to_keep: 1,
          },
        });
        account.refuse.add("POST /maintenance-configs");
        yield* maintain(account, behind(30));
        expect(expirationOf(account)).toBe("disabled");
      }),
  );

  it.effect(
    "turns expiration off while behind even when reading the events table stalls",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.stall.add(
          "GET /namespaces/openhawk/tables/events_v1/maintenance-configs",
        );
        const run = yield* Effect.forkChild(maintain(account, behind(30)));
        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(run);
        expect(expirationOf(account)).toBe("disabled");
      }),
  );

  it.effect(
    "keeps the rest of the lake maintained while caught up when reading the events table stalls",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.stall.add(
          "GET /namespaces/openhawk/tables/events_v1/maintenance-configs",
        );
        const run = yield* Effect.forkChild(maintain(account, behind(1)));
        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(run);
        expect(account.credential).toBe("basin-token");
        expect(account.catalog).toEqual(maintained);
        expect(identityOf(account)).toMatchObject(identityMaintained);
      }),
  );

  it.effect(
    "stores no catalog credential while behind when Cloudflare refuses to turn expiration off",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.credential = undefined;
        account.refuse.add(
          "POST /namespaces/openhawk/tables/events_v1/maintenance-configs",
        );
        yield* maintain(account, behind(30));
        expect(account.credential).toBeUndefined();
        account.refuse.clear();
        yield* maintain(account, behind(30));
        expect(expirationOf(account)).toBe("disabled");
        expect(account.credential).toBe("basin-token");
      }),
  );

  it.effect(
    "turns expiration off and keeps the lake maintained when reading the events table stalls between 12 and 24 hours behind",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.credential = undefined;
        account.tables.set("openhawk.events_v1", {
          compaction: { state: "enabled", target_size_mb: "128" },
          snapshot_expiration: {
            state: "enabled",
            max_snapshot_age: "1h",
            min_snapshots_to_keep: 5,
          },
        });
        account.tables.set("identity.identity_state", {
          compaction: { state: "enabled", target_size_mb: "128" },
        });
        account.stall.add(
          "GET /namespaces/openhawk/tables/events_v1/maintenance-configs",
        );
        const run = yield* Effect.forkChild(maintain(account, behind(18)));
        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(run);
        expect(expirationOf(account)).toBe("disabled");
        expect(account.catalog).toEqual(held);
        expect(account.credential).toBe("basin-token");
        expect(identityOf(account)).toMatchObject({ compaction: off });
      }),
  );

  it.effect(
    "stores no catalog credential while behind when the events table answers 404",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.tables.delete("openhawk.events_v1");
        yield* maintain(account, { kind: "unread", reason: "no table" });
        expect(account.credential).toBeUndefined();
      }),
  );

  it.effect(
    "keeps the decided age and count on a held table, so turning the catalog on again can't bring back other values",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.tables.set("openhawk.events_v1", {
          compaction: { state: "enabled", target_size_mb: "128" },
          snapshot_expiration: {
            state: "enabled",
            max_snapshot_age: "1h",
            min_snapshots_to_keep: 5,
          },
        });
        yield* maintain(account, behind(30));
        account.catalog = {
          compaction: { state: "enabled", target_size_mb: "128" },
          snapshot_expiration: { state: "disabled" },
        };
        yield* turnCatalogExpirationOn(account);
        expect(eventsOf(account)?.snapshot_expiration).toEqual({
          state: "enabled",
          max_snapshot_age: "7d",
          min_snapshots_to_keep: 1,
        });
      }),
  );

  it.effect(
    "turns expiration off before other maintenance, so a stalled credential write can't keep it on",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.stall.add("POST /credential");
        const run = yield* Effect.forkChild(maintain(account, behind(30)));
        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(run);
        expect(expirationOf(account)).toBe("disabled");
      }),
  );

  it.effect(
    "turns expiration off when someone set other values while the fold is between 12 and 24 hours behind",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.tables.set("openhawk.events_v1", {
          compaction: { state: "enabled", target_size_mb: "128" },
          snapshot_expiration: {
            state: "enabled",
            max_snapshot_age: "1h",
            min_snapshots_to_keep: 5,
          },
        });
        yield* maintain(account, behind(18));
        expect(expirationOf(account)).toBe("disabled");
      }),
  );

  it.effect(
    "turns nothing on while caught up until the events table holds the decided age and count",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.tables.set("openhawk.events_v1", {
          compaction: { state: "enabled", target_size_mb: "128" },
          snapshot_expiration: {
            state: "enabled",
            max_snapshot_age: "1h",
            min_snapshots_to_keep: 5,
          },
        });
        account.refuse.add(
          "POST /namespaces/openhawk/tables/events_v1/maintenance-configs",
        );
        yield* maintain(account, behind(11));
        expect(account.credential).toBeUndefined();
        expect(account.catalog.snapshot_expiration?.state).toBe("disabled");
        account.refuse.clear();
        yield* maintain(account, behind(11));
        expect(account.credential).toBe("basin-token");
        expect(eventsOf(account)).toEqual(maintained);
      }),
  );
});
