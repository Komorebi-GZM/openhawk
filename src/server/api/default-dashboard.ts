import { Effect } from "effect";

import type { StarterInsight } from "../../projects/projects.ts";
import { layoutAt } from "../../shared/tile-layout.ts";
import { mintShortId } from "./dashboard-views.ts";
import { DEFAULT_INSIGHTS } from "./insight-query.ts";

export const defaultStarters: Effect.Effect<
  readonly StarterInsight[],
  Effect.Error<typeof mintShortId>,
  Effect.Services<typeof mintShortId>
> = Effect.forEach(DEFAULT_INSIGHTS, (insight, index) =>
  Effect.map(mintShortId, (shortId) => ({
    shortId,
    name: insight.name,
    query: JSON.stringify(insight.query),
    layouts: JSON.stringify(layoutAt(index)),
  })),
);
