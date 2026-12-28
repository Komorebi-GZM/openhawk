import { Context, Effect, Layer } from "effect";

import { readSourceAndMap } from "../errors/symbol-data.ts";
import type { SymbolIndex } from "../errors/symbol-index.ts";
import { buildIndex, loadIndex } from "../errors/symbol-index.ts";
import type { StackFrame } from "./test-bundle.ts";
import {
  CHECKOUT_SOURCE,
  scopedTestBundle,
  symbolSet,
  throwFromCheckout,
} from "./test-bundle.ts";

const NEXT_RELEASE = `export function formatPrice(price: number): string {
  return \`$\${price.toFixed(2)}\`;
}

${CHECKOUT_SOURCE}`;

const CALLBACKS_SOURCE = `globalThis.listeners.push(
  (price: number): number => {
    if (price < 0) {
      throw new RangeError("negative price");
    }
    return price;
  },
  (price: number): number => {
    if (price > 100) {
      throw new RangeError("price too high");
    }
    return price;
  },
);
`;

const CALLBACKS_NEXT_RELEASE = `${CALLBACKS_SOURCE}
export const double = (price: number): number => price * 2;
`;

export interface Indexed {
  readonly chunkId: string;
  readonly index: SymbolIndex;
}

export interface Build extends Indexed {
  readonly frames: readonly StackFrame[];
}

export interface ScriptBuild extends Indexed {
  readonly script: string;
}

const indexed = Effect.fn("indexed")(function* indexed(
  chunkId: string,
  source: string,
) {
  const bundle = yield* scopedTestBundle("openhawk-frames-", source);
  const stored = buildIndex(
    yield* Effect.fromResult(
      readSourceAndMap(symbolSet(bundle.script, bundle.map)),
    ),
  );
  const build: ScriptBuild = {
    chunkId,
    index: loadIndex(stored),
    script: bundle.script,
  };
  return build;
});

const built = Effect.fn("built")(function* built(
  chunkId: string,
  source: string,
) {
  const { script, ...rest } = yield* indexed(chunkId, source);
  const build: Build = { ...rest, frames: yield* throwFromCheckout(script) };
  return build;
});

export class Builds extends Context.Service<
  Builds,
  {
    readonly first: Build;
    readonly second: Build;
    readonly anonymous: ScriptBuild;
    readonly anonymousNext: ScriptBuild;
  }
>()("openhawk/test/SymbolicateBuilds") {}

export const buildsLayer = Layer.effect(
  Builds,
  Effect.gen(function* makeBuilds() {
    return {
      first: yield* built("chunk-1", CHECKOUT_SOURCE),
      second: yield* built("chunk-2", NEXT_RELEASE),
      anonymous: yield* indexed("callbacks-1", CALLBACKS_SOURCE),
      anonymousNext: yield* indexed("callbacks-2", CALLBACKS_NEXT_RELEASE),
    };
  }),
);
