import type { Node } from "../ast-walk.ts";
import { children } from "../ast-walk.ts";
import { catching } from "../errors.ts";
import { parse } from "../parser.ts";
import type { CompileEnv } from "./context.ts";

const namesIn = (node: Node): readonly string[] => {
  if (node.kind === "field") {
    return node.chain.slice(1);
  }
  return node.kind === "index" &&
    node.index.kind === "constant" &&
    typeof node.index.value === "string"
    ? [node.index.value]
    : [];
};

export const propertyNames = catching(
  (
    text: string,
    { values, params }: Pick<CompileEnv, "values" | "params">,
  ): readonly string[] => {
    const names = new Set<string>();
    const stack: Node[] = [parse(text, values), ...(params?.values() ?? [])];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      for (const name of namesIn(node)) {
        names.add(name);
      }
      stack.push(...children(node));
    }
    return [...names];
  },
);
