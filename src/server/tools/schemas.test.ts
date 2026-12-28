import { expect, it } from "@effect/vitest";
import { listTools } from "@every-app/sdk/testing";
import { Predicate } from "effect";

import { worker } from "../testing/tools.ts";

type Node = Readonly<Record<string, unknown>>;

const CLIENT_NAME_LENGTH = 64;
const LONGEST_PREFIX = "mcp__openhawk__";
const SCHEMA_MAPS = ["properties", "$defs"];
const SCHEMA_LISTS = ["anyOf", "allOf", "oneOf", "prefixItems"];
const SCHEMAS = ["items", "additionalProperties", "not"];

const childrenOf = (node: Node): readonly (readonly [string, unknown])[] => [
  ...[...SCHEMA_MAPS, ...SCHEMA_LISTS].flatMap((keyword) =>
    Object.entries(node[keyword] ?? {}).map(
      ([key, child]) => [`${keyword}/${key}`, child] as const,
    ),
  ),
  ...SCHEMAS.flatMap((keyword) =>
    keyword in node ? [[keyword, node[keyword]] as const] : [],
  ),
];

const nodesOf = (
  schema: unknown,
  path: string,
): readonly (readonly [string, Node])[] =>
  Predicate.isObject(schema)
    ? [
        [path, schema],
        ...childrenOf(schema).flatMap(([key, child]) =>
          nodesOf(child, `${path}/${key}`),
        ),
      ]
    : [];

const published = async () => {
  const { tools } = await listTools(worker);
  expect(tools.length).toBeGreaterThan(0);
  return tools;
};

const breaking = async (breaks: (node: Node, root: Node) => boolean) =>
  (await published()).flatMap(({ name, inputSchema }) =>
    nodesOf(inputSchema, name)
      .filter(([, node]) => breaks(node, { ...inputSchema }))
      .map(([path]) => path),
  );

it("says what every array holds", async () => {
  expect(
    await breaking((node) => node["type"] === "array" && !("items" in node)),
  ).toEqual([]);
});

it("says which properties every object has", async () => {
  expect(
    await breaking(
      (node) => node["type"] === "object" && !("properties" in node),
    ),
  ).toEqual([]);
});

it("publishes no `not`", async () => {
  expect(await breaking((node) => "not" in node)).toEqual([]);
});

it("requires only properties it describes, and refers only to its own definitions", async () => {
  expect(
    await breaking(({ required, properties }) => {
      const known = Object.keys(properties ?? {});
      return (
        Array.isArray(required) &&
        required.some((name) => !known.includes(String(name)))
      );
    }),
  ).toEqual([]);
  expect(
    await breaking(({ $ref: ref }, root) => {
      const names = Object.keys(root["$defs"] ?? {});
      return (
        ref !== undefined && !names.some((name) => ref === `#/$defs/${name}`)
      );
    }),
  ).toEqual([]);
});

it("takes an object at the top, without a choice of shapes", async () => {
  for (const { name, inputSchema } of await published()) {
    expect(inputSchema, name).toMatchObject({ type: "object" });
    for (const keyword of ["anyOf", "oneOf", "allOf", "enum", "$ref"]) {
      expect(inputSchema, name).not.toHaveProperty(keyword);
    }
  }
});

it("has names every client takes, also behind its prefix", async () => {
  const names = (await published()).map(({ name }) => name);
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) {
    expect(name).toMatch(/^[a-z][\d_a-z]*$/u);
    expect(`${LONGEST_PREFIX}${name}`.length).toBeLessThanOrEqual(
      CLIENT_NAME_LENGTH,
    );
  }
});
