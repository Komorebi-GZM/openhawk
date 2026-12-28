import { notFound } from "@tanstack/react-router";
import {
  Cause,
  Data,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
} from "effect";
import type { Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry, Reactivity } from "effect/reactivity";

import type { Client, Services } from "./request.ts";
import {
  Api,
  Origin,
  apiLayer,
  needsShorterRange,
  statusOf,
} from "./request.ts";

export type Result<Value> = AsyncResult.AsyncResult<Value, unknown>;
export type QueryAtom<Value> = Atom.Writable<Result<Value>, Value>;
export type ActionAtom<Input, Value> = Atom.AtomResultFn<Input, Value, unknown>;

type Load<Value> = Effect.Effect<Value, unknown, Services>;

const FRESH: Duration.Input = "30 seconds";
const KEPT: Duration.Input = "5 minutes";

export const runtime = Atom.runtime(
  Layer.provideMerge(
    apiLayer,
    Layer.merge(
      FetchHttpClient.layer,
      Layer.sync(Origin, () => globalThis.location.origin),
    ),
  ),
);

export const api = <Value, Failure>(
  call: (client: Client) => Effect.Effect<Value, Failure>,
): Effect.Effect<Value, Failure, Api> => Effect.flatMap(Api, call);

export const errorOf = (cause: Cause.Cause<unknown>): unknown =>
  Cause.squash(cause);

const reconnected = Atom.make((get) => {
  if (typeof window === "undefined") {
    return 0;
  }
  let count = 0;
  const online = () => {
    count += 1;
    get.setSelf(count);
  };
  window.addEventListener("online", online);
  get.addFinalizer(() => {
    window.removeEventListener("online", online);
  });
  return count;
});

const refocused = Atom.make(
  (get) => get(reconnected) + get(Atom.windowFocusSignal),
);

interface Serial<Value> {
  readonly key: string;
  readonly schema: Schema.Codec<Value, unknown>;
}

export interface QueryOptions<Value = never> {
  readonly keys?: readonly string[];
  readonly fresh?: Duration.Input;
  readonly refetchOnFocus?: boolean;
  readonly serial?: Serial<Value>;
}

const serialized = <Value>(
  loaded: Atom.Atom<Result<Value>>,
  serial: Serial<Value> | undefined,
): Atom.Atom<Result<Value>> =>
  serial === undefined
    ? loaded
    : Atom.serializable(loaded, {
        key: serial.key,
        schema: AsyncResult.Schema({ success: serial.schema }),
        skipInitialRun: true,
      });

const members = new WeakMap<Atom.Atom<unknown>, Atom.Atom<unknown>>();

const fetches = new WeakSet<Atom.Atom<unknown>>();

const shownWhileWaiting = <Value>(
  next: Result<Value>,
  shown: Option.Option<Result<Value>>,
): Result<Value> =>
  next.waiting && Option.isSome(shown) && AsyncResult.isSuccess(shown.value)
    ? AsyncResult.waiting(shown.value)
    : next;

export const query = <Value>(
  load: Load<Value> | ((get: Atom.AtomContext) => Load<Value>),
  options: QueryOptions<Value> = {},
): QueryAtom<Value> => {
  const fetched = Effect.isEffect(load)
    ? runtime.atom(load)
    : runtime.atom(load);
  fetches.add(fetched);
  const loaded = serialized<Value>(fetched, options.serial);
  const reactive =
    options.keys === undefined
      ? loaded
      : runtime.factory.withReactivity(options.keys)(loaded);
  const cached = Atom.setIdleTTL(
    Atom.writable(
      (get) => shownWhileWaiting(get(reactive), get.self<Result<Value>>()),
      (ctx, value: Value) => {
        ctx.setSelf(AsyncResult.success(value));
      },
      (refresh) => {
        refresh(reactive);
      },
    ),
    KEPT,
  );
  const revalidated = Atom.swr(cached, {
    staleTime: options.fresh ?? FRESH,
    revalidateOnFocus: options.refetchOnFocus === true ? "always" : true,
    focusSignal: options.refetchOnFocus === true ? refocused : reconnected,
  });
  const member = Atom.writable(
    (get) => get(revalidated),
    (ctx, value: Value) => {
      ctx.set(cached, value);
    },
    (refresh) => {
      refresh(cached);
    },
  );
  members.set(cached, member);
  return member;
};

export const queryFamily = <Input, Value>(
  load: (
    input: Input,
  ) => Load<Value> | ((get: Atom.AtomContext) => Load<Value>),
  options: (input: Input) => QueryOptions<Value> = () => ({}),
): ((input: Input) => QueryAtom<Value>) =>
  Atom.family((input: Input) => query(load(input), options(input)));

export const idle: Atom.Atom<Result<never>> = Atom.make(AsyncResult.initial());

export const action = <Input, Value>(
  run: (input: Input, get: Atom.FnContext) => Load<Value>,
  keys: (input: Input) => readonly string[],
): ActionAtom<Input, Value> =>
  runtime.fn((input: Input, get) =>
    Effect.ensuring(run(input, get), Reactivity.invalidate(keys(input))),
  );

export const invalidate = runtime.fn((keys: readonly string[]) =>
  Reactivity.invalidate(keys),
);

export const pollWhile = <Value>(
  source: Atom.Atom<Result<Value>>,
  every: Duration.Input,
  when: (result: Result<Value>) => boolean,
): Atom.Atom<Result<Value>> =>
  Atom.readable(
    (get) => {
      get(Atom.windowFocusSignal);
      const result = get(source);
      if (
        !result.waiting &&
        when(result) &&
        document.visibilityState === "visible"
      ) {
        const timer = setTimeout(
          () => {
            get.refresh(source);
          },
          Duration.toMillis(Duration.fromInputUnsafe(every)),
        );
        get.addFinalizer(() => {
          clearTimeout(timer);
        });
      }
      return result;
    },
    (refresh) => {
      refresh(source);
    },
  );

export type Reads = Effect.Effect<unknown, unknown, AtomRegistry.AtomRegistry>;

export const read = <Value>(
  atom: Atom.Atom<Result<Value>>,
): Effect.Effect<Value, unknown, AtomRegistry.AtomRegistry> =>
  Effect.flatMap(AtomRegistry.AtomRegistry, (registry) => {
    const failed = AsyncResult.isFailure(registry.get(atom));
    if (failed) {
      registry.refresh(atom);
    }
    return AtomRegistry.getResult(registry, atom, {
      suspendOnWaiting: failed,
    });
  });

export const readAll = (atoms: readonly Atom.Atom<Result<unknown>>[]): Reads =>
  Effect.forEach(atoms, read, { concurrency: "unbounded", discard: true });

export interface PageReads {
  readonly critical: Reads;
  readonly deferred: Reads;
}

export const nothing: Reads = Effect.void;

const forRouter = (failure: unknown) =>
  statusOf(failure) === 404 ? notFound() : failure;

type Stage = { readonly kind: "server" } | { readonly kind: "browser" };

export interface Loading {
  readonly atoms: AtomRegistry.AtomRegistry;
  readonly stage: Stage;
}

export class NotSentToBrowser extends Data.TaggedError("NotSentToBrowser")<{
  readonly reads: number;
}> {}

const sentToBrowser = (atoms: AtomRegistry.AtomRegistry) =>
  Effect.suspend(() => {
    const reads = [...atoms.getNodes().values()].filter((node) =>
      fetches.has(node.atom),
    ).length;
    return reads === 0
      ? Effect.void
      : Effect.fail(new NotSentToBrowser({ reads }));
  });

const settled = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isFailure(exit)) {
    const failure = Cause.squash(exit.cause);
    if (!needsShorterRange(failure)) {
      throw forRouter(failure);
    }
  }
};

export const load = (
  { atoms, stage }: Loading,
  cause: "preload" | "enter" | "stay",
  reads: PageReads,
): Promise<void> | undefined => {
  const inRegistry = (each: Reads) =>
    each.pipe(
      Effect.asVoid,
      Effect.provideService(AtomRegistry.AtomRegistry, atoms),
    );
  if (stage.kind === "server") {
    return Effect.runPromiseExit(
      Effect.andThen(inRegistry(reads.critical), sentToBrowser(atoms)),
    ).then(settled);
  }
  const start = (each: Reads) => Effect.runFork(inRegistry(each));
  start(Effect.ignore(reads.deferred));
  if (cause !== "enter") {
    start(Effect.ignore(reads.critical));
    return undefined;
  }
  const critical = start(reads.critical);
  const done = critical.pollUnsafe();
  if (done !== undefined && Exit.isSuccess(done)) {
    return undefined;
  }
  return Effect.runPromiseExit(Fiber.join(critical)).then(settled);
};
