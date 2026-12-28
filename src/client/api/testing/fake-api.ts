import { Effect, Layer } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";

import { runtime } from "../atoms.ts";
import type { Respond, Services } from "../request.ts";
import { answeredBy } from "../request.ts";

export const ORIGIN = "http://openhawk.test";

const atomRegistry = Layer.unwrap(
  Effect.map(Effect.context<Services>(), (context) =>
    AtomRegistry.layerOptions({
      initialValues: [
        Atom.initialValue(runtime.layer, Layer.succeedContext(context)),
      ],
    }),
  ),
);

export const fakeApi = (
  origin: string,
  respond: Respond,
): Layer.Layer<AtomRegistry.AtomRegistry | Services> =>
  atomRegistry.pipe(Layer.provideMerge(answeredBy(origin, respond)));
