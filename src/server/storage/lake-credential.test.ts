import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  caughtUp,
  cloudDefaults,
  eventsOf,
  identityMaintained,
  identityOf,
  maintain,
  maintained,
  off,
} from "../testing/cloudflare-catalog.ts";

describe("the lake's maintenance credential", () => {
  it.effect.each([
    ["caught up", caughtUp],
    ["unread", { kind: "unread", reason: "no events table" }],
  ] as const)(
    "stores no credential on a new lake until identity compaction is off, with the fold lag %s",
    ([, lag]) =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        const created = { compaction: { state: "enabled" } };
        const path =
          "/namespaces/identity/tables/identity_state/maintenance-configs";
        account.tables.clear();
        yield* maintain(account, lag);
        expect(account.credential).toBeUndefined();
        account.tables.set("openhawk.events_v1", created);
        yield* maintain(account);
        expect(account.credential).toBeUndefined();
        account.tables.set("identity.identity_state", created);
        for (const refused of [`GET ${path}`, `POST ${path}`]) {
          account.refuse = new Set([refused]);
          yield* maintain(account);
          expect(account.credential).toBeUndefined();
        }
        account.refuse.clear();
        yield* maintain(account);
        expect(account.credential).toBe("basin-token");
        expect(account.catalog).toEqual(maintained);
        expect(eventsOf(account)).toEqual(maintained);
        expect(identityOf(account)).toMatchObject(identityMaintained);
      }),
  );

  it.effect.each([
    "/maintenance-configs",
    "/namespaces/identity/tables/identity_state/maintenance-configs",
  ])(
    "stores no credential while expiration with other values can't be changed at %s",
    (path) =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        const expiring = {
          compaction: { state: "disabled" },
          snapshot_expiration: { state: "enabled" },
        };
        account.catalog = expiring;
        account.tables.set("identity.identity_state", expiring);
        account.refuse.add(`POST ${path}`);
        yield* maintain(account);
        expect(account.credential).toBeUndefined();
        account.refuse.clear();
        yield* maintain(account);
        expect(account.credential).toBe("basin-token");
        expect(account.catalog).toEqual(maintained);
        expect(identityOf(account)).toMatchObject(identityMaintained);
      }),
  );

  it.effect(
    "sets the catalog on the next run when Cloudflare refuses it after the credential",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        const untouched = account.catalog;
        account.refuse.add("POST /maintenance-configs");
        yield* maintain(account);
        expect(account.credential).toBe("basin-token");
        expect(account.catalog).toEqual(untouched);
        expect(identityOf(account)).toMatchObject({ compaction: off });
        account.refuse.clear();
        yield* maintain(account);
        expect(account.catalog).toEqual(maintained);
        expect(eventsOf(account)).toEqual(maintained);
        expect(identityOf(account)).toMatchObject(identityMaintained);
      }),
  );

  it.effect("stores the credential when the catalog's compaction is off", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      account.catalog = { compaction: off, snapshot_expiration: off };
      yield* maintain(account);
      expect(account.credential).toBe("basin-token");
      expect(account.catalog).toEqual(maintained);
      expect(eventsOf(account)).toEqual(maintained);
      expect(identityOf(account)).toMatchObject(identityMaintained);
    }),
  );

  it.effect.each(["missing", "unread"] as const)(
    "renews an existing lake's credential and settings when its identity table is %s",
    (identity) =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        account.credential = "revoked-token";
        account.catalog = cloudDefaults().catalog;
        if (identity === "missing") {
          account.tables.delete("identity.identity_state");
        } else {
          account.refuse.add(
            "GET /namespaces/identity/tables/identity_state/maintenance-configs",
          );
        }
        yield* maintain(account);
        expect(account.credential).toBe("basin-token");
        expect(account.catalog).toEqual(maintained);
      }),
  );
});
