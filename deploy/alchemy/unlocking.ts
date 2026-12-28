import type { PersistedState, StateService } from "alchemy/State";
import { isActionState } from "alchemy/State";
import { Effect } from "effect";

const unprotected = <Row extends { readonly removalPolicy?: unknown }>(
  row: Row,
) =>
  row.removalPolicy === "protect"
    ? { ...row, removalPolicy: "destroy" as const }
    : row;

const unlocked = (row: PersistedState): PersistedState => {
  if (isActionState(row)) {
    return row;
  }
  return row.status === "updating"
    ? unprotected({ ...row, old: unprotected(row.old) })
    : unprotected(row);
};

export const unlock = Effect.fn("unlock")(function* unlock(
  state: StateService,
  install: { readonly stack: string; readonly stage: string },
) {
  const saved = yield* Effect.forEach(yield* state.list(install), (fqn) =>
    Effect.map(state.get({ ...install, fqn }), (row) => ({ fqn, row })),
  );
  for (const { fqn, row } of saved) {
    if (row !== undefined) {
      yield* state.set({ ...install, fqn, value: unlocked(row) });
    }
  }
  return saved.length;
});
