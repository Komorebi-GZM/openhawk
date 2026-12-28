import { createServer } from "node:net";
import type { Server } from "node:net";

import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Fiber, Layer, Result } from "effect";
import { ConnectionError, SqlError, UnknownError } from "effect/sql/SqlError";
import { TestClock } from "effect/testing";

import { postgresDatabase, requestPgLayer } from "../../db/database.ts";
import { FoldStatus } from "../../fold/fold.ts";
import { r2CatalogUpkeep } from "../../stacks/cloudflare/lake-upkeep.ts";
import type { Account } from "../testing/cloudflare-catalog.ts";
import {
  cloudDefaults,
  cloudflare,
  eventsOf,
  lake,
  maintain,
} from "../testing/cloudflare-catalog.ts";
import { capturedLogs } from "../testing/logs.ts";
import { EventTables } from "./event-tables.ts";
import { maintainLakeInHousekeeping } from "./lake-housekeeping.ts";
import { LakeUpkeep } from "./lake-upkeep.ts";

const refused = new SqlError({
  reason: new ConnectionError({ cause: "refused", message: "refused" }),
});
const full = new SqlError({
  reason: new UnknownError({ cause: "full", message: "database is full" }),
});

const reading = (positions: FoldStatus["Service"]["positions"]) =>
  Layer.succeed(FoldStatus, {
    positions,
    dropDeletedLanes: Effect.fail(full),
    failuresAt: () => Effect.fail(full),
    block: () => Effect.fail(full),
    unblock: Effect.fail(full),
    quarantined: Effect.fail(full),
  });
const nothingFolded = reading(
  Effect.succeed({ cursor: null, lanes: [], deleted: [] }),
);

const eventsHoursOld = (hours: number) =>
  Layer.succeed(EventTables, {
    identityBuilds: Effect.die("housekeeping reads the events table only"),
    events: Effect.succeed({
      resolver: {
        reader: () => Promise.reject(new Error("housekeeping reads no files")),
      },
      load: Effect.clockWith((clock) =>
        Effect.map(clock.currentTimeMillis, (now) => ({
          "format-version": 2,
          location: "s3://lake/events",
          "last-sequence-number": 1,
          "last-updated-ms": now,
          "last-column-id": 1,
          "current-schema-id": 1,
          schemas: [],
          "default-spec-id": 0,
          "partition-specs": [],
          "last-partition-id": 1000,
          "sort-orders": [{ "order-id": 0, fields: [] }],
          "default-sort-order-id": 0,
          "table-uuid": "events",
          "current-snapshot-id": 1,
          snapshots: [
            {
              "snapshot-id": 1,
              "sequence-number": 1,
              "timestamp-ms": now - hours * 3_600_000,
              "manifest-list": "manifest-1",
              summary: {
                operation: "append",
                "added-records": "1",
                "added-data-files": "1",
              },
            },
          ],
        })),
      ),
    }),
  });

const housekeep = (
  account: Account,
  database: Parameters<typeof maintainLakeInHousekeeping>[0],
  hours = 1,
) =>
  maintainLakeInHousekeeping(database).pipe(
    Effect.provide(
      Layer.merge(
        eventsHoursOld(hours),
        Layer.effect(LakeUpkeep, r2CatalogUpkeep(lake)).pipe(
          Layer.provide(cloudflare(account)),
        ),
      ),
    ),
  );

const expirationOf = (account: Account) =>
  eventsOf(account)?.snapshot_expiration?.state;

const expiring = Effect.gen(function* () {
  const account = cloudDefaults();
  yield* maintain(account);
  expect(expirationOf(account)).toBe("enabled");
  return account;
});

const silentServer = Effect.acquireRelease(
  Effect.callback<Server>((resume) => {
    const server = createServer((socket) => {
      socket.on("error", () => {
        socket.destroy();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      resume(Effect.succeed(server));
    });
  }),
  (server) =>
    Effect.sync(() => {
      server.close();
    }),
);

const housekeepWith = (PAUSE_ERASING: string, account: Account) =>
  housekeep(account, Result.succeed(nothingFolded)).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ PAUSE_ERASING }),
    ),
  );

describe("lake maintenance in housekeeping", () => {
  it.effect("keeps expiration off while erasing is paused", () =>
    Effect.gen(function* () {
      const account = yield* expiring;
      const logs = capturedLogs();
      yield* logs.capture(housekeepWith("true", account));
      expect(expirationOf(account)).toBe("disabled");
      expect(account.catalog.snapshot_expiration?.state).toBe("disabled");
      expect(logs.lines.join("\n")).toContain("PAUSE_ERASING is true");
      yield* housekeepWith("true", account);
      expect(expirationOf(account)).toBe("disabled");
      yield* housekeepWith("false", account);
      expect(expirationOf(account)).toBe("enabled");
      expect(account.catalog.snapshot_expiration?.state).toBe("enabled");
    }),
  );

  it.effect(
    "says the fold is behind over 24 hours, or when that is unknown",
    () =>
      Effect.gen(function* () {
        const account = yield* expiring;
        const reads = Result.succeed(nothingFolded);
        const refuses = Result.succeed(reading(Effect.fail(refused)));
        expect(yield* housekeep(account, reads, 23)).toEqual({ behind: false });
        expect(yield* housekeep(account, reads, 25)).toEqual({ behind: true });
        expect(yield* housekeep(account, refuses, 1)).toEqual({ behind: true });
        expect(yield* housekeepWith("true", account)).toEqual({
          behind: false,
        });
      }),
  );

  it.effect("keeps expiration off when the pause setting is unknown", () =>
    Effect.gen(function* () {
      const account = yield* expiring;
      const logs = capturedLogs();
      yield* logs.capture(housekeepWith("paused", account));
      expect(expirationOf(account)).toBe("disabled");
      expect(logs.lines.join("\n")).toContain(
        "PAUSE_ERASING must be true or false.",
      );
    }),
  );

  it.effect(
    "keeps expiration on while the fold is caught up, needing no database write",
    () =>
      Effect.gen(function* () {
        const account = yield* expiring;
        yield* housekeep(account, Result.succeed(nothingFolded));
        expect(expirationOf(account)).toBe("enabled");
      }),
  );

  it.effect("turns expiration off when the fold is over a day behind", () =>
    Effect.gen(function* () {
      const account = yield* expiring;
      yield* housekeep(account, Result.succeed(nothingFolded), 25);
      expect(expirationOf(account)).toBe("disabled");
    }),
  );

  it.effect.each([
    [
      "the fold's progress can't be read",
      Result.succeed(reading(Effect.fail(refused))),
    ],
    [
      "the database can't be reached",
      Result.succeed(
        Layer.effectDiscard(Effect.fail(refused)).pipe(
          Layer.provideMerge(nothingFolded),
        ),
      ),
    ],
    [
      "the database crashes",
      Result.succeed(
        Layer.effectDiscard(Effect.die(refused)).pipe(
          Layer.provideMerge(nothingFolded),
        ),
      ),
    ],
    [
      "the database isn't configured",
      Result.fail({ message: "no HYPERDRIVE binding" }),
    ],
  ] as const)("turns expiration off when %s", ([, database]) =>
    Effect.gen(function* () {
      const account = yield* expiring;
      yield* housekeep(account, database);
      expect(expirationOf(account)).toBe("disabled");
    }),
  );

  it.effect("turns expiration off when the database stops answering", () =>
    Effect.gen(function* () {
      const account = yield* expiring;
      const run = yield* Effect.forkChild(
        housekeep(account, Result.succeed(reading(Effect.never))),
      );
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(run);
      expect(expirationOf(account)).toBe("disabled");
    }),
  );

  it.live(
    "turns expiration off when Postgres takes the connection and never answers",
    () =>
      Effect.gen(function* () {
        const address = (yield* silentServer).address();
        const port =
          address !== null && typeof address === "object" ? address.port : 0;
        const account = yield* expiring;
        yield* housekeep(
          account,
          Result.succeed(
            postgresDatabase(
              requestPgLayer(`postgres://a:b@127.0.0.1:${port}/c`),
            ),
          ),
        );
        expect(expirationOf(account)).toBe("disabled");
      }).pipe(Effect.scoped),
    30_000,
  );
});
