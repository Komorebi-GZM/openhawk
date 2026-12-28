import { expect } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { IdentityLog } from "../../identity-log/identity-log.ts";
import { Issues } from "../../issues/issues.ts";
import { LakeScope } from "../../lake-scope/lake-scope.ts";
import { onEachDatabase, TestDatabase } from "../testing/databases.ts";
import {
  during,
  seedIssue,
  send,
  untitledIssuePath,
} from "../testing/visibility.ts";

const QUERY_TIME = "20 millis";

const logged =
  (log: string[], name: string) =>
  <Args extends readonly unknown[], Value, Failure>(
    query: (...args: Args) => Effect.Effect<Value, Failure>,
  ) =>
  (...args: Args) =>
    Effect.gen(function* () {
      log.push(`${name} starts`);
      const answer = yield* query(...args);
      yield* Effect.sleep(QUERY_TIME);
      log.push(`${name} ends`);
      return answer;
    });

const loggedDatabase = (log: string[]) =>
  Effect.map(TestDatabase, ({ layer }) =>
    Layer.mergeAll(
      Layer.effect(
        Issues,
        Effect.map(Issues, (issues) =>
          Issues.of({
            ...issues,
            count: logged(log, "count")(issues.count),
            page: logged(log, "list")(issues.page),
          }),
        ),
      ),
      Layer.effect(
        IdentityLog,
        Effect.map(IdentityLog, (identities) =>
          IdentityLog.of({
            ...identities,
            state: logged(log, "erasures")(identities.state),
          }),
        ),
      ),
      Layer.effect(
        LakeScope,
        Effect.map(LakeScope, (scope) =>
          LakeScope.of({
            ...scope,
            policy: logged(log, "policy")(scope.policy),
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(layer)),
  );

const together = (one: string, other: string) => [
  [`${one} starts`, `${other} starts`],
  [`${one} ends`, `${other} ends`],
];

const inPairs = (steps: readonly string[]) =>
  [steps.slice(0, 2), steps.slice(2)].map((pair) => pair.toSorted());

onEachDatabase("The issue list", (it) => {
  it.effect("checks visibility before its first query and after its last", () =>
    Effect.gen(function* test() {
      yield* seedIssue;
      yield* untitledIssuePath;
      const log: string[] = [];
      const { answer } = yield* during(
        send("/error_tracking/issues/", {}, yield* loggedDatabase(log)),
        () => Effect.sync(() => log.push("lake read ends")),
      );
      expect(answer.status).toBe(200);
      expect(inPairs(log.slice(0, 4))).toEqual(together("erasures", "policy"));
      expect(inPairs(log.slice(4, 8))).toEqual(together("count", "list"));
      expect(log.slice(8, -4)).toContain("lake read ends");
      expect(inPairs(log.slice(-4))).toEqual(together("erasures", "policy"));
    }),
  );
});
