import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { scriptedPg } from "../server/testing/scripted-pg.ts";
import { QuerySlots } from "./query-slots.ts";

const claiming = (lane: "api" | "app", lost: number, open = 1) =>
  Effect.gen(function* () {
    const seen = { tries: 0 };
    const answer = yield* Effect.flatMap(QuerySlots, (slots) =>
      slots.leased(lane, 1, Effect.succeed("read")),
    ).pipe(
      Effect.catchTag("SlotsBusy", () => Effect.succeed("busy")),
      Effect.provide(
        scriptedPg((sql) => {
          if (!sql.includes("pg_try_advisory_xact_lock")) {
            return Effect.succeed([]);
          }
          seen.tries += 1;
          return Effect.succeed([{ slot: seen.tries > lost ? 1 : null, open }]);
        }),
      ),
    );
    return [answer, seen.tries];
  });

it.effect("tries a lost slot again, once for each slot of the lane", () =>
  Effect.gen(function* () {
    expect(yield* claiming("api", 0)).toEqual(["read", 1]);
    expect(yield* claiming("api", 3)).toEqual(["read", 4]);
    expect(yield* claiming("api", 4)).toEqual(["busy", 4]);
    expect(yield* claiming("app", 6)).toEqual(["read", 7]);
    expect(yield* claiming("app", 7)).toEqual(["busy", 7]);
  }),
);

it.effect("doesn't try again when the lane is full", () =>
  Effect.gen(function* () {
    expect(yield* claiming("api", 4, 0)).toEqual(["busy", 1]);
    expect(yield* claiming("app", 7, 0)).toEqual(["busy", 1]);
  }),
);
