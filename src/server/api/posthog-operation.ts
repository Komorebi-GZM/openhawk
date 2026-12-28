import { Context, Predicate } from "effect";
import { OpenApi } from "effect/http-api";

import { AccessScope } from "./envelope.ts";
import { KEY_SCHEME } from "./security.ts";

interface PostHogOperation {
  readonly id: string;
  readonly tags: readonly [string, ...string[]];
  readonly scope: string;
  readonly requiredQuery?: readonly string[];
  readonly pathFormats?: Readonly<Record<string, string>>;
  readonly pathTypes?: Readonly<Record<string, object>>;
  readonly queryTypes?: Readonly<Record<string, object>>;
}

const INTEGER_QUERY: Readonly<Record<string, object>> = {
  limit: { type: "integer" },
  offset: { type: "integer" },
  group_type_index: { type: "integer" },
};

const shaped =
  (operation: PostHogOperation) =>
  (spec: Record<string, unknown>): Record<string, unknown> => {
    const parameters: unknown = spec["parameters"];
    const required = operation.requiredQuery ?? [];
    const queryTypes = { ...INTEGER_QUERY, ...operation.queryTypes };
    const pathFormats = operation.pathFormats ?? {};
    for (const parameter of Array.isArray(parameters) ? parameters : []) {
      if (!Predicate.isObject(parameter)) {
        continue;
      }
      const { name } = parameter;
      if (typeof name !== "string") {
        continue;
      }
      if (parameter["in"] === "query") {
        if (required.includes(name)) {
          parameter["required"] = true;
        }
        parameter["schema"] = queryTypes[name] ?? { type: "string" };
      }
      const format = pathFormats[name];
      if (parameter["in"] === "path" && format !== undefined) {
        parameter["schema"] = { type: "string", format };
      }
      const pathType = operation.pathTypes?.[name];
      if (parameter["in"] === "path" && pathType !== undefined) {
        parameter["schema"] = pathType;
      }
    }
    return spec;
  };

export const postHogOperation = (operation: PostHogOperation) =>
  OpenApi.annotations({
    identifier: operation.id,
    override: {
      tags: operation.tags,
      security: [{ [KEY_SCHEME]: [operation.scope] }],
    },
    transform: shaped(operation),
  }).pipe(Context.add(AccessScope, operation.scope));
