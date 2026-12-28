import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import type { ResourceClass, ResourceLike } from "alchemy/Resource";
import { State } from "alchemy/State";
import { Effect, Layer, Schema } from "effect";

import { ScriptFailure } from "../../scripts/script-main.ts";
import { lakeMetadataProvider } from "./lake-metadata.ts";

const liveProvider = Effect.fn("liveProvider")(function* liveProvider<
  Resource extends ResourceLike,
>(resource: ResourceClass<Resource>) {
  const cloudflare = yield* Cloudflare.Providers;
  const registered = cloudflare.get<Resource>(resource.Type);
  if (registered === undefined) {
    return yield* Effect.die(`Alchemy has no provider for ${resource.Type}.`);
  }
  return yield* Provider.providerForMode(registered, "live");
});

const startedHere = Effect.fn("startedHere")(function* startedHere(
  fqn: string,
  instanceId: string,
) {
  const { name, stage } = yield* Alchemy.Stack;
  const state = yield* yield* State;
  const saved = yield* state.get({ stack: name, stage, fqn });
  return (
    saved !== undefined &&
    "instanceId" in saved &&
    saved.instanceId === instanceId
  );
});

const resuming = <Resource extends ResourceLike>(
  resource: ResourceClass<Resource>,
  isSame: (found: Resource["Attributes"], wanted: Resource["Props"]) => boolean,
) =>
  Provider.effect(
    resource,
    Effect.map(liveProvider(resource), (provider) => ({
      ...provider,
      read: Effect.fn("readResuming")(function* (input) {
        const found = yield* provider.read?.(input) ?? Effect.undefined;
        const resumed =
          found !== undefined &&
          Unowned.is(found) &&
          isSame(found, input.olds) &&
          (yield* startedHere(input.fqn, input.instanceId));
        return resumed ? { ...found } : found;
      }),
    })),
  );

const isQuota = Schema.is(
  Schema.Struct({
    _tag: Schema.Literal("UnprocessableEntity"),
    message: Schema.String.check(Schema.isPattern(/quota exceeded/iu)),
  }),
);

const streams = Provider.effect(
  Cloudflare.Basin.Stream,
  Effect.map(liveProvider(Cloudflare.Basin.Stream), (provider) => ({
    ...provider,
    reconcile: (input) =>
      Effect.mapError(provider.reconcile(input), (error) =>
        isQuota(error)
          ? new ScriptFailure({
              message: `Your Cloudflare account has reached its limit of event streams in Pipelines (${error.message}). Delete one you don't need, or ask Cloudflare for a higher limit.`,
            })
          : error,
      ),
  })),
);

export const providers = Layer.provideMerge(
  Layer.mergeAll(
    lakeMetadataProvider,
    resuming(
      Cloudflare.Access.Application,
      (found, wanted) => found.name === wanted.name,
    ),
    resuming(Cloudflare.Basin.Catalog, () => true),
    streams,
  ),
  Cloudflare.providers(),
);
