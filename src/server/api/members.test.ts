import { describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";

import { listed } from "../testing/users.ts";
import type { Member } from "./members.ts";
import { MembersUnavailable, requestMembers } from "./members.ts";

const directory = () => {
  const state: { members: Member[]; down: boolean; calls: number } = {
    members: [listed("alice")],
    down: false,
    calls: 0,
  };
  const fetchList = Effect.suspend(() => {
    state.calls += 1;
    return state.down
      ? Effect.fail(new MembersUnavailable({ cause: "down" }))
      : Effect.succeed([...state.members]);
  });
  return { state, fetchList };
};

describe("requestMembers", () => {
  it.effect("asks EveryApp once per request", () =>
    Effect.gen(function* test() {
      const { state, fetchList } = directory();
      const members = requestMembers(fetchList);
      expect(Option.isSome(yield* members.member("alice"))).toBe(true);
      expect(Option.isNone(yield* members.member("bob"))).toBe(true);
      expect(state.calls).toBe(1);
    }),
  );

  it.effect(
    "refuses a member removed from the workspace on the next request",
    () =>
      Effect.gen(function* test() {
        const { state, fetchList } = directory();
        expect(
          Option.isSome(yield* requestMembers(fetchList).member("alice")),
        ).toBe(true);
        state.members = [];
        expect(
          Option.isNone(yield* requestMembers(fetchList).member("alice")),
        ).toBe(true);
      }),
  );

  it.effect(
    "fails when EveryApp can't list, even right after a request it answered",
    () =>
      Effect.gen(function* test() {
        const { state, fetchList } = directory();
        yield* requestMembers(fetchList).member("alice");
        state.down = true;
        expect(
          yield* Effect.flip(requestMembers(fetchList).member("alice")),
        ).toBeInstanceOf(MembersUnavailable);
      }),
  );
});
