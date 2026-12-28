import { expect, it } from "@effect/vitest";
import { Duration, Effect, Option } from "effect";
import type { Scope } from "effect";

import type { LakeUpkeep, UpkeepConfig } from "./lake-upkeep.ts";
import { UpkeepFailed } from "./lake-upkeep.ts";

export interface LakeUpkeepUnderTest {
  readonly open: Effect.Effect<
    {
      readonly upkeep: LakeUpkeep["Service"];
      readonly withoutTables: LakeUpkeep["Service"];
      readonly refusingWrites: LakeUpkeep["Service"];
      readonly unreachable: LakeUpkeep["Service"];
      readonly secret: string;
      readonly credential: Effect.Effect<string | undefined>;
    },
    never,
    Scope.Scope
  >;
}

const ON: UpkeepConfig = {
  compaction: { on: true, targetMb: 256 },
  expiration: { on: true, olderThan: Duration.days(2), keepLast: 100 },
};

export const lakeUpkeepContract = (under: LakeUpkeepUnderTest) => {
  const test = (
    name: string,
    body: (
      opened: Effect.Success<LakeUpkeepUnderTest["open"]>,
    ) => Effect.Effect<void, unknown>,
  ) => {
    it.effect(name, () => Effect.scoped(Effect.flatMap(under.open, body)));
  };

  test("gives back what was written to the catalog and to each table", ({
    upkeep,
  }) =>
    Effect.gen(function* () {
      yield* upkeep.storeCredential;
      yield* upkeep.write("catalog", ON);
      yield* upkeep.write("events", ON);
      yield* upkeep.write("identity", {
        compaction: { on: false },
        expiration: { on: false },
      });
      expect(yield* upkeep.read("catalog")).toMatchObject(Option.some(ON));
      expect(yield* upkeep.read("events")).toEqual(Option.some(ON));
      expect(yield* upkeep.read("identity")).toMatchObject(
        Option.some({ compaction: { on: false }, expiration: { on: false } }),
      );
    }));

  test("keeps an age that is not a whole number of days", ({ upkeep }) =>
    Effect.gen(function* () {
      yield* upkeep.storeCredential;
      yield* upkeep.write("catalog", ON);
      const expiration = {
        on: true,
        olderThan: Duration.hours(6),
        keepLast: 100,
      };
      yield* upkeep.write("identity", { expiration });
      expect(yield* upkeep.read("identity")).toMatchObject(
        Option.some({ expiration }),
      );
    }));

  test("holds expiration and keeps its age and count", ({ upkeep }) =>
    Effect.gen(function* () {
      yield* upkeep.storeCredential;
      yield* upkeep.write("catalog", ON);
      yield* upkeep.write("events", ON);
      yield* upkeep.write("events", {
        expiration: { on: false, olderThan: Duration.days(3), keepLast: 4320 },
      });
      expect(yield* upkeep.read("events")).toEqual(
        Option.some({
          compaction: { on: true, targetMb: 256 },
          expiration: {
            on: false,
            olderThan: Duration.days(3),
            keepLast: 4320,
          },
        }),
      );
    }));

  test("changes only the parts a write names", ({ upkeep }) =>
    Effect.gen(function* () {
      yield* upkeep.storeCredential;
      yield* upkeep.write("catalog", ON);
      yield* upkeep.write("catalog", { compaction: { on: false } });
      expect(yield* upkeep.read("catalog")).toMatchObject(
        Option.some({
          compaction: { on: false, targetMb: 256 },
          expiration: ON.expiration,
        }),
      );
    }));

  test("answers None for a table the lake does not have yet, but always reads the catalog", ({
    withoutTables,
  }) =>
    Effect.gen(function* () {
      expect(yield* withoutTables.read("events")).toEqual(Option.none());
      expect(yield* withoutTables.read("identity")).toEqual(Option.none());
      expect(Option.isSome(yield* withoutTables.read("catalog"))).toBe(true);
    }));

  test("stores the credential", ({ upkeep, credential, secret }) =>
    Effect.gen(function* () {
      expect(yield* credential).toBeUndefined();
      yield* upkeep.storeCredential;
      expect(yield* credential).toBe(secret);
    }));

  test("turns catalog upkeep off without a credential, but on only with one", ({
    upkeep,
  }) =>
    Effect.gen(function* () {
      const held = { ...ON.expiration, on: false };
      yield* upkeep.write("catalog", { expiration: held });
      for (const wanted of [
        { compaction: ON.compaction },
        { expiration: ON.expiration },
      ]) {
        expect(
          yield* Effect.flip(upkeep.write("catalog", wanted)),
        ).toBeInstanceOf(UpkeepFailed);
      }
      expect(yield* upkeep.read("catalog")).toMatchObject(
        Option.some({ expiration: held }),
      );
      yield* upkeep.storeCredential;
      yield* upkeep.write("catalog", ON);
      expect(yield* upkeep.read("catalog")).toMatchObject(Option.some(ON));
    }));

  test("fails a refused write with UpkeepFailed and changes nothing", ({
    upkeep,
    refusingWrites,
  }) =>
    Effect.gen(function* () {
      yield* upkeep.storeCredential;
      yield* upkeep.write("catalog", ON);
      const failures = yield* Effect.forEach(
        [
          refusingWrites.write("catalog", { compaction: { on: false } }),
          refusingWrites.storeCredential,
        ],
        Effect.flip,
      );
      expect(
        failures.map((failure) => failure instanceof UpkeepFailed),
      ).toEqual([true, true]);
      expect(yield* upkeep.read("catalog")).toMatchObject(Option.some(ON));
    }));

  test("fails every call with UpkeepFailed when unreachable, and never shows the secret", ({
    unreachable,
    secret,
  }) =>
    Effect.gen(function* () {
      const failures = yield* Effect.forEach(
        [
          unreachable.read("catalog"),
          unreachable.read("events"),
          unreachable.write("events", ON),
          unreachable.storeCredential,
        ],
        Effect.flip,
      );
      expect(
        failures.map((failure) => failure instanceof UpkeepFailed),
      ).toEqual([true, true, true, true]);
      expect(failures.some((failure) => failure.message.includes(secret))).toBe(
        false,
      );
      expect(unreachable.redact(`token ${secret}`)).not.toContain(secret);
    }));
};
