import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, Predicate } from "effect";

import * as app from "../testing/app.ts";
import { ALLOWED } from "./posthog-spec.test-support.ts";

type Node = Readonly<Record<string, unknown>>;

const isNode = (value: unknown): value is Node =>
  Predicate.isObject(value) && !Array.isArray(value);

const nodeOf = (value: unknown): Node => (isNode(value) ? value : {});

const posthogDocument = Effect.gen(function* posthogDocument() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const posthog: unknown = JSON.parse(
    yield* fs.readFileString(
      path.join(import.meta.dirname, "__fixtures__", "posthog-api-shapes.json"),
    ),
  );
  return nodeOf(posthog);
});

const listOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

const at = (node: unknown, ...keys: readonly string[]): unknown => {
  let value = node;
  for (const key of keys) {
    value = isNode(value) ? value[key] : undefined;
  }
  return value;
};

type Mode = "request" | "response";

interface Walk {
  readonly document: Node;
  readonly mode: Mode;
  readonly leaves: Map<string, string>;
}

const resolve = (
  document: Node,
  node: unknown,
  seen: ReadonlySet<string>,
): { readonly schema: Node; readonly seen: ReadonlySet<string> } => {
  const ref = at(node, "$ref");
  if (typeof ref !== "string") {
    const schema = nodeOf(node);
    const fixed = schema["const"] ?? at(listOf(schema["allOf"])[0], "const");
    return {
      schema: fixed === undefined ? schema : { ...schema, enum: [fixed] },
      seen,
    };
  }
  if (seen.has(ref)) {
    return { schema: {}, seen };
  }
  return resolve(
    document,
    at(document, ...ref.slice(2).split("/")),
    new Set([...seen, ref]),
  );
};

const isNull = (schema: Node) =>
  schema["type"] === "null" ||
  (listOf(schema["enum"]).length === 1 && listOf(schema["enum"])[0] === null);

const isEnumOnly = (schema: Node) =>
  Array.isArray(schema["enum"]) && schema["properties"] === undefined;

const typeOf = (schema: Node) => {
  const type =
    typeof schema["type"] === "string"
      ? schema["type"]
      : listOf(schema["type"]).find((each) => each !== "null");
  return {
    type: typeof type === "string" ? type : "",
    nullable: listOf(schema["type"]).includes("null"),
  };
};

const hidden = (walk: Walk, node: unknown, seen: ReadonlySet<string>) => {
  const flag = walk.mode === "request" ? "readOnly" : "writeOnly";
  return (
    at(node, flag) === true ||
    resolve(walk.document, node, seen).schema[flag] === true
  );
};

interface Place {
  readonly path: string;
  readonly required: boolean;
  readonly nullable: boolean;
  readonly seen: ReadonlySet<string>;
}

const leaf = (place: Place, schema: Node, nullable: boolean) => {
  const { type } = typeOf(schema);
  const choices = listOf(schema["enum"]).filter((choice) => choice !== null);
  return [
    type === "integer" ? "number" : type,
    Array.isArray(schema["enum"])
      ? `=${choices.map((choice) => JSON.stringify(choice)).join(",")}`
      : "",
    nullable ? "?" : "",
    place.required ? "!" : "",
  ].join("");
};

const walkSchema = (walk: Walk, node: unknown, place: Place): void => {
  const { schema, seen } = resolve(walk.document, node, place.seen);
  const single = listOf(schema["allOf"]);
  if (single.length === 1) {
    walkSchema(walk, single[0], {
      ...place,
      seen,
      nullable: place.nullable || schema["nullable"] === true,
    });
    return;
  }
  const variants = listOf(schema["anyOf"] ?? schema["oneOf"]).map(
    (variant) => resolve(walk.document, variant, seen).schema,
  );
  const kept = variants.filter((variant) => !isNull(variant));
  const nullable =
    place.nullable ||
    schema["nullable"] === true ||
    kept.length < variants.length ||
    typeOf(schema).nullable ||
    listOf(schema["enum"]).includes(null);
  if (kept.length > 1 && kept.every((variant) => isEnumOnly(variant))) {
    const type = kept.map((variant) => typeOf(variant).type).find(Boolean);
    walk.leaves.set(
      place.path,
      leaf(
        place,
        {
          ...(type === undefined ? {} : { type }),
          enum: [
            ...new Set(kept.flatMap((variant) => listOf(variant["enum"]))),
          ],
        },
        nullable,
      ),
    );
    return;
  }
  const [only] = kept;
  if (kept.length === 1) {
    walkSchema(walk, only, { ...place, seen, nullable });
    return;
  }
  walk.leaves.set(place.path, leaf(place, schema, nullable));
  for (const [index, variant] of kept.entries()) {
    walkSchema(walk, variant, {
      path: `${place.path}|${index}`,
      required: false,
      nullable: false,
      seen,
    });
  }
  const required = listOf(schema["required"]);
  for (const [key, property] of Object.entries(nodeOf(schema["properties"]))) {
    if (!hidden(walk, property, seen)) {
      walkSchema(walk, property, {
        path: `${place.path}.${key}`,
        required: required.includes(key),
        nullable: false,
        seen,
      });
    }
  }
  const items = nodeOf(schema["items"]);
  if (Object.keys(items).length > 0) {
    walkSchema(walk, items, {
      path: `${place.path}[]`,
      required: false,
      nullable: false,
      seen,
    });
  }
};

const JSON_SCHEMA = ["content", "application/json", "schema"] as const;

const operationLeaves = (document: Node, operation: Node) => {
  const leaves = new Map<string, string>();
  const walk = (mode: Mode, node: unknown, path: string) => {
    walkSchema({ document, mode, leaves }, node, {
      path,
      required: false,
      nullable: false,
      seen: new Set(),
    });
  };
  leaves.set(
    "operationId",
    String(operation["operationId"]).replaceAll(/_(?<letter>[a-z])/gu, (part) =>
      part.slice(1).toUpperCase(),
    ),
  );
  for (const parameter of listOf(operation["parameters"])) {
    const { schema } = resolve(document, parameter, new Set());
    const where = schema["in"];
    if (where === "query" || where === "path") {
      const key = `${where}:${String(schema["name"])}`;
      walk("request", schema["schema"], key);
      leaves.set(
        key,
        `${leaves.get(key) ?? ""}${schema["required"] === true ? "!" : ""}`,
      );
    }
  }
  const body = at(operation, "requestBody", ...JSON_SCHEMA);
  if (body !== undefined) {
    walk("request", body, "body");
  }
  for (const [status, response] of Object.entries(
    nodeOf(operation["responses"]),
  )) {
    const schema = at(response, ...JSON_SCHEMA);
    if (status.startsWith("2")) {
      if (schema === undefined) {
        leaves.set("response", "no body");
      } else {
        walk("response", schema, "response");
      }
    }
  }
  return leaves;
};

const operations = (document: Node) =>
  new Map(
    Object.entries(nodeOf(document["paths"])).flatMap(([path, methods]) =>
      Object.entries(nodeOf(methods)).map(
        ([method, operation]) =>
          [
            `${method.toUpperCase()} ${path}`,
            operationLeaves(document, nodeOf(operation)),
          ] as const,
      ),
    ),
  );

const escaped = (text: string) =>
  text.replaceAll(/[$()+.?[\\\]^{|}]/gu, String.raw`\$&`);

const pattern = (allowed: string) => {
  const glob = allowed.split(" ").length === 2 ? `${allowed} *` : allowed;
  return new RegExp(
    `^${glob
      .split("*")
      .map((part) => escaped(part))
      .join(".*")}$`,
    "u",
  );
};

const isCovered =
  (allowed: string) =>
  (difference: { readonly operation: string; readonly key: string }) =>
    pattern(allowed).test(`${difference.operation} ${difference.key}`);

const openhawkDocument = Effect.map(app.call("/api/schema/"), (answer) =>
  nodeOf(JSON.parse(answer.text)),
);

layer(Layer.merge(NodeServices.layer, app.testApp))(
  "/api/schema/ against PostHog's spec",
  (it) => {
    it.effect(
      "matches PostHog's operations, parameters and shapes, apart from the allowed differences",
      () =>
        Effect.gen(function* test() {
          const ours = operations(yield* openhawkDocument);
          const theirs = operations(yield* posthogDocument);
          const differences = [...ours].flatMap(([operation, leaves]) => {
            const reference = theirs.get(operation);
            if (reference === undefined) {
              return [{ operation, key: "", ours: "served", theirs: "absent" }];
            }
            return [...new Set([...leaves.keys(), ...reference.keys()])]
              .filter((key) => leaves.get(key) !== reference.get(key))
              .map((key) => ({
                operation,
                key,
                ours: leaves.get(key) ?? "absent",
                theirs: reference.get(key) ?? "absent",
              }));
          });
          expect(
            differences
              .filter((difference) =>
                Object.keys(ALLOWED).every(
                  (allowed) => !isCovered(allowed)(difference),
                ),
              )
              .map(
                (difference) =>
                  `${difference.operation} ${difference.key}: OpenHawk ${difference.ours}, PostHog ${difference.theirs}`,
              ),
          ).toEqual([]);
          expect(
            differences.filter(
              ({ operation, theirs: posthog }) =>
                operation.includes("/error_tracking/query/") &&
                posthog === "absent",
            ),
          ).toEqual([]);
          expect(
            Object.keys(ALLOWED).filter(
              (allowed) => !differences.some(isCovered(allowed)),
            ),
          ).toEqual([]);
          expect(
            [...theirs.keys()].filter((operation) => !ours.has(operation)),
          ).toEqual([]);
        }),
    );
  },
);
