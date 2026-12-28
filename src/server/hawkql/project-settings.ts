import { Effect, Option } from "effect";

import { Projects } from "../../projects/projects.ts";
import { PropertyTypes } from "../../property-types/property-types.ts";
import { EMPTY_LAYOUT } from "./compile/index.ts";

export const propertyTypesOf = (projectId: number, names: readonly string[]) =>
  names.length === 0
    ? Effect.succeed(EMPTY_LAYOUT.propertyTypes)
    : Effect.flatMap(PropertyTypes, (types) => types.of(projectId, names));

export const weekStartOf = (projectId: number) =>
  Effect.gen(function* readWeekStart() {
    const project = yield* (yield* Projects).get(projectId);
    return Option.match(project, {
      onNone: () => 0 as const,
      onSome: ({ settings }) =>
        settings["week_start_day"] === 1 ? (1 as const) : (0 as const),
    });
  });
