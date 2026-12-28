import { describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Result } from "effect";

import { r2CatalogUpkeep } from "../../stacks/cloudflare/lake-upkeep.ts";
import type { Account } from "../testing/cloudflare-catalog.ts";
import {
  behind,
  caughtUp,
  cloudDefaults,
  cloudflare,
  eventsOf,
  identityMaintained,
  identityOf,
  lake,
  maintain,
  maintained,
  off,
} from "../testing/cloudflare-catalog.ts";
import { whileRunning } from "./lake-housekeeping.ts";
import {
  EXPIRATION_GUARD,
  Upkeep,
  UpkeepStepRefused,
  advance,
  upkeepStep,
} from "./lake-maintenance.ts";
import { RunEnded } from "./single-run.ts";

const stepFrom = (
  account: Account,
  state: Upkeep,
  stillRunning: Effect.Effect<void, RunEnded> = Effect.void,
) =>
  Effect.flatMap(r2CatalogUpkeep(lake), (upkeep) =>
    upkeepStep(whileRunning(upkeep, stillRunning), EXPIRATION_GUARD)(state),
  ).pipe(Effect.provide(cloudflare(account)));

const catalogDefaults = {
  compaction: { on: true, targetMb: 128 },
  expiration: { on: false, olderThan: Duration.days(7), keepLast: 100 },
};

const SAMPLES: Record<Upkeep["_tag"], Upkeep> = {
  Start: Upkeep.Start({ lag: caughtUp }),
  EventsUnguarded: Upkeep.EventsUnguarded({ expiration: "expiring" }),
  EventsGuarded: Upkeep.EventsGuarded({ expiration: "expiring" }),
  GuardFailed: Upkeep.GuardFailed({ expiration: "expiring" }),
  CredentialSent: Upkeep.CredentialSent({
    expiration: "expiring",
    catalog: undefined,
  }),
  CredentialWithheld: Upkeep.CredentialWithheld({
    expiration: "expiring",
    catalog: undefined,
  }),
  CatalogSet: Upkeep.CatalogSet({ expiration: "expiring" }),
  IdentityUncompacted: Upkeep.IdentityUncompacted({ expiration: "expiring" }),
  Done: Upkeep.Done({ expiration: "expiring" }),
};

const LEGAL = [
  "Start -> EventsUnguarded",
  "Start -> EventsGuarded",
  "EventsUnguarded -> EventsGuarded",
  "EventsUnguarded -> GuardFailed",
  "EventsGuarded -> CredentialSent",
  "EventsGuarded -> Done",
  "GuardFailed -> CredentialWithheld",
  "CredentialSent -> CatalogSet",
  "CredentialWithheld -> CatalogSet",
  "CatalogSet -> IdentityUncompacted",
  "IdentityUncompacted -> Done",
];

describe("lake maintenance steps", () => {
  it.effect(
    "starts guarded when the events table already expires with OpenHawk's values",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        expect(
          yield* stepFrom(account, Upkeep.Start({ lag: caughtUp })),
        ).toEqual(Upkeep.EventsGuarded({ expiration: "expiring" }));
      }),
  );

  it.effect("starts guarded when the lake has no events table yet", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      account.tables.clear();
      expect(yield* stepFrom(account, Upkeep.Start({ lag: caughtUp }))).toEqual(
        Upkeep.EventsGuarded({ expiration: "expiring" }),
      );
    }),
  );

  it.effect(
    "starts unguarded when the events table may expire with other values",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        expect(
          yield* stepFrom(account, Upkeep.Start({ lag: caughtUp })),
        ).toEqual(Upkeep.EventsUnguarded({ expiration: "expiring" }));
        expect(account.writes).toBe(0);
      }),
  );

  it.effect(
    "starts unguarded and held when the fold is over a day behind",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        yield* maintain(account);
        expect(
          yield* stepFrom(account, Upkeep.Start({ lag: behind(30) })),
        ).toEqual(Upkeep.EventsUnguarded({ expiration: "held" }));
      }),
  );

  it.effect("guards the events table by holding its expiration", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      expect(
        yield* stepFrom(
          account,
          Upkeep.EventsUnguarded({ expiration: "expiring" }),
        ),
      ).toEqual(Upkeep.EventsGuarded({ expiration: "expiring" }));
      expect(eventsOf(account)?.snapshot_expiration).toEqual({
        state: "disabled",
        max_snapshot_age: "7d",
        min_snapshots_to_keep: 1,
      });
    }),
  );

  it.effect("fails the guard when Cloudflare refuses the hold", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      account.refuse.add(
        "POST /namespaces/openhawk/tables/events_v1/maintenance-configs",
      );
      expect(
        yield* stepFrom(
          account,
          Upkeep.EventsUnguarded({ expiration: "expiring" }),
        ),
      ).toEqual(Upkeep.GuardFailed({ expiration: "expiring" }));
      expect(eventsOf(account)?.snapshot_expiration).toBeUndefined();
    }),
  );

  it.effect("sends the credential only once the events table is guarded", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      expect(
        yield* stepFrom(
          account,
          Upkeep.EventsGuarded({ expiration: "expiring" }),
        ),
      ).toEqual(
        Upkeep.CredentialSent({
          expiration: "expiring",
          catalog: catalogDefaults,
        }),
      );
      expect(account.credential).toBe("basin-token");
      expect(account.catalog).toEqual(cloudDefaults().catalog);
      expect(identityOf(account)).toMatchObject({
        compaction: { state: "disabled" },
        snapshot_expiration: { state: "disabled" },
      });
    }),
  );

  it.effect("withholds the credential when the guard failed", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      expect(
        yield* stepFrom(
          account,
          Upkeep.GuardFailed({ expiration: "expiring" }),
        ),
      ).toEqual(
        Upkeep.CredentialWithheld({
          expiration: "expiring",
          catalog: catalogDefaults,
        }),
      );
      expect(account.credential).toBeUndefined();
      expect(account.writes).toBe(0);
    }),
  );

  it.effect("turns catalog expiration on after the credential is sent", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      account.credential = "basin-token";
      expect(
        yield* stepFrom(
          account,
          Upkeep.CredentialSent({ expiration: "expiring", catalog: undefined }),
        ),
      ).toEqual(Upkeep.CatalogSet({ expiration: "expiring" }));
      expect(account.catalog).toEqual(maintained);
    }),
  );

  it.effect(
    "keeps catalog expiration off when the credential was withheld",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.credential = "basin-token";
        account.catalog = { compaction: { state: "disabled" } };
        expect(
          yield* stepFrom(
            account,
            Upkeep.CredentialWithheld({
              expiration: "expiring",
              catalog: undefined,
            }),
          ),
        ).toEqual(Upkeep.CatalogSet({ expiration: "expiring" }));
        expect(account.catalog).toEqual({
          compaction: { state: "enabled", target_size_mb: "128" },
          snapshot_expiration: {
            state: "disabled",
            max_snapshot_age: "7d",
            min_snapshots_to_keep: 1,
          },
        });
      }),
  );

  it.effect(
    "turns identity compaction off and leaves its expiration for the next step",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.catalog = maintained;
        const before = identityOf(account)?.snapshot_expiration;
        expect(
          yield* stepFrom(
            account,
            Upkeep.CatalogSet({ expiration: "expiring" }),
          ),
        ).toEqual(Upkeep.IdentityUncompacted({ expiration: "expiring" }));
        expect(identityOf(account)?.compaction).toMatchObject(off);
        expect(identityOf(account)?.snapshot_expiration).toEqual(before);
      }),
  );

  it.effect(
    "sets the events table and identity expiration last, then is done",
    () =>
      Effect.gen(function* () {
        const account = cloudDefaults();
        account.catalog = maintained;
        expect(
          yield* stepFrom(
            account,
            Upkeep.IdentityUncompacted({ expiration: "expiring" }),
          ),
        ).toEqual(Upkeep.Done({ expiration: "expiring" }));
        expect(eventsOf(account)).toEqual(maintained);
        expect(identityOf(account)?.snapshot_expiration).toEqual(
          identityMaintained.snapshot_expiration,
        );
      }),
  );

  it.effect("changes nothing once the run has ended", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      const ended = Effect.fail(new RunEnded({ message: "another run began" }));
      const states = [
        Upkeep.EventsUnguarded({ expiration: "expiring" }),
        Upkeep.EventsGuarded({ expiration: "expiring" }),
        Upkeep.CredentialSent({ expiration: "expiring", catalog: undefined }),
        Upkeep.CredentialWithheld({
          expiration: "expiring",
          catalog: undefined,
        }),
        Upkeep.CatalogSet({ expiration: "expiring" }),
        Upkeep.IdentityUncompacted({ expiration: "expiring" }),
      ];
      yield* Effect.forEach(states, (state) => stepFrom(account, state, ended));
      expect(account.writes).toBe(0);
      expect(account.credential).toBeUndefined();
    }),
  );

  it.effect("has no step after done", () =>
    Effect.gen(function* () {
      const account = cloudDefaults();
      expect(
        yield* Effect.flip(
          stepFrom(account, Upkeep.Done({ expiration: "expiring" })),
        ),
      ).toEqual(new UpkeepStepRefused({ from: "Done", to: "Done" }));
      expect(account.writes).toBe(0);
    }),
  );

  it.effect("refuses every step the table does not allow", () =>
    Effect.gen(function* () {
      const tags = [
        "Start",
        "EventsUnguarded",
        "EventsGuarded",
        "GuardFailed",
        "CredentialSent",
        "CredentialWithheld",
        "CatalogSet",
        "IdentityUncompacted",
        "Done",
      ] as const;
      const pairs = tags.flatMap((from) =>
        tags.map((to) => [from, to] as const),
      );
      const outcomes = yield* Effect.forEach(pairs, ([from, to]) =>
        Effect.map(
          Effect.result(advance(SAMPLES[from], SAMPLES[to])),
          (result) => [`${from} -> ${to}`, Result.isSuccess(result)] as const,
        ),
      );
      expect(
        outcomes.filter(([, allowed]) => allowed).map(([pair]) => pair),
      ).toEqual(LEGAL);
      const refused = yield* Effect.flip(
        advance(SAMPLES.GuardFailed, SAMPLES.CredentialSent),
      );
      expect(refused).toEqual(
        new UpkeepStepRefused({ from: "GuardFailed", to: "CredentialSent" }),
      );
    }),
  );
});
