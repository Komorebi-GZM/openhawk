import {
  useAtom,
  useAtomRefresh,
  useAtomSet,
  useAtomValue,
} from "@effect/atom-react";
import { Function, Option } from "effect";
import type { Exit } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";

import type { ActionAtom, Result } from "./atoms.ts";
import { errorOf } from "./atoms.ts";

export interface Query<Value> {
  readonly result: Result<Value>;
  readonly retry: () => void;
}

export const LOADING: Query<never> = {
  result: AsyncResult.initial(true),
  retry: Function.constVoid,
};

export interface Action<Input, Value> {
  readonly run: (input: Input) => Promise<Exit.Exit<Value, unknown>>;
  readonly pending: boolean;
  readonly failed: boolean;
  readonly error: unknown;
  readonly reset: () => void;
}

export const useResult = <Value>(
  atom: Atom.Atom<Result<Value>>,
): Query<Value> => ({
  result: useAtomValue(atom),
  retry: useAtomRefresh(atom),
});

export const dataOf = <Value>({ result }: Query<Value>): Value | undefined =>
  Option.getOrUndefined(AsyncResult.value(result));

export const failureOf = (result: Result<unknown>): Option.Option<unknown> =>
  AsyncResult.isFailure(result) && !result.waiting
    ? Option.some(errorOf(result.cause))
    : Option.none();

export const isUnsettled = ({ result }: Query<unknown>): boolean =>
  Option.isNone(AsyncResult.value(result)) && Option.isNone(failureOf(result));

export const useLastLoaded = <At>(
  query: Query<unknown>,
  of: string,
  at: At,
): At => {
  const [last, setLast] = useState<{
    readonly of: string;
    readonly at: At;
  } | null>(null);
  if (
    AsyncResult.isSuccess(query.result) &&
    (last?.of !== of || last.at !== at)
  ) {
    setLast({ of, at });
  }
  return last?.of === of && isUnsettled(query) ? last.at : at;
};

export const useAction = <Input, Value>(
  atom: ActionAtom<Input, Value>,
): Action<Input, Value> => {
  const [result, run] = useAtom(atom, { mode: "promiseExit" });
  const set = useAtomSet(atom);
  const failure = failureOf(result);
  return {
    run,
    pending: result.waiting,
    failed: Option.isSome(failure),
    error: Option.getOrUndefined(failure),
    reset: () => {
      set(Atom.Reset);
    },
  };
};
