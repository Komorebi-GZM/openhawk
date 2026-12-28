// Modified from https://github.com/getsentry/js-source-scopes/blob/0.7.3/src/swc.rs
import type {
  AnyNode,
  AssignmentProperty,
  Class,
  MethodDefinition,
  Options,
  Property,
} from "acorn";
import { Parser } from "acorn";
import { Function, Predicate, Result } from "effect";

import { checkTextLength } from "./mappings.ts";
import type { Name, Place } from "./scope-name.ts";
import { classNameAt, inObject, nameAt, Namer, NOWHERE } from "./scope-name.ts";
import { lastWhere } from "./search.ts";

declare module "acorn" {
  interface Parser {
    declareName: () => void;
    checkLocalExport: () => void;
    finishNode(node: AnyNode, type: string): AnyNode;
  }
}

export const SCOPE_STRIDE = 5;
export const SCOPE_NAME = 4;

export interface Position {
  readonly line: number;
  readonly column: number;
}

export interface Scope {
  readonly start: Position;
  readonly end: Position;
  readonly name: string | undefined;
}

type NameBetween = (start: Position, end: Position) => string | undefined;

export interface MapNames {
  readonly original: NameBetween;
  readonly closing: NameBetween;
}

type FunctionNode = Extract<
  AnyNode,
  {
    readonly type:
      | "FunctionDeclaration"
      | "FunctionExpression"
      | "ArrowFunctionExpression";
  }
>;

interface Visit {
  readonly nodes: readonly AnyNode[];
  readonly place: Place;
}

const isNode = (value: unknown): value is AnyNode =>
  Predicate.hasProperty(value, "type") && Predicate.isString(value.type);

const valuesOf = (node: object): unknown[] => Object.values(node);

const childrenOf = (node: AnyNode): AnyNode[] =>
  valuesOf(node).flatMap((value): AnyNode[] => {
    if (Array.isArray(value)) {
      return value.filter((item) => isNode(item));
    }
    return isNode(value) ? [value] : [];
  });

const LINE_END = /\r\n|[\n\r\u2028\u2029]/gu;

const lineStarts = (source: string): number[] => {
  const starts = [0];
  for (const { 0: end, index } of source.matchAll(LINE_END)) {
    starts.push(index + end.length);
  }
  return starts;
};

const positionIn =
  (starts: readonly number[]) =>
  (offset: number): Position => {
    const line =
      lastWhere(0, starts.length - 1, (at) => (starts[at] ?? 0) <= offset) ?? 0;
    return { line, column: offset - (starts[line] ?? 0) };
  };

const PARSE_OPTIONS: Options = {
  ecmaVersion: "latest",
  allowHashBang: true,
  allowAwaitOutsideFunction: true,
  allowImportExportEverywhere: true,
  allowReturnOutsideFunction: true,
  preserveParens: true,
};

const isAccessor = (node: AnyNode): boolean =>
  node.type === "Property" && node.kind !== "init";

const parserFor = (onFunction: (node: FunctionNode) => void): typeof Parser =>
  Parser.extend(
    (Base) =>
      class FunctionScopeParser extends Base {
        private waiting: FunctionNode | undefined;

        public override readonly declareName = Function.constVoid;
        public override readonly checkLocalExport = Function.constVoid;

        public override finishNode(node: AnyNode, type: string): AnyNode {
          const finished = super.finishNode(node, type);
          if (this.waiting !== undefined && !isAccessor(finished)) {
            onFunction(this.waiting);
          }
          this.waiting = undefined;
          if (finished.type === "FunctionExpression") {
            this.waiting = finished;
          } else if (
            finished.type === "FunctionDeclaration" ||
            finished.type === "ArrowFunctionExpression"
          ) {
            onFunction(finished);
          }
          return finished;
        }
      },
  );

const prune = (node: FunctionNode) => {
  node.body = {
    type: "BlockStatement",
    start: node.body.start,
    end: node.body.end,
    body: [],
  };
};

const isConstructor = ({ kind, key, computed, value }: MethodDefinition) =>
  kind === "constructor" ||
  (kind === "method" &&
    !computed &&
    !value.generator &&
    ((key.type === "Identifier" && key.name === "constructor") ||
      (key.type === "Literal" && key.value === "constructor")));

const compare = (left: Scope, right: Scope): number =>
  left.start.line - right.start.line || left.start.column - right.start.column;

class FunctionFinder {
  public readonly pieces: Scope[] = [];
  private readonly at: (offset: number) => Position;
  private readonly names: MapNames;
  private readonly namer: Namer;
  private length = 0;

  public constructor(at: (offset: number) => Position, names: MapNames) {
    this.at = at;
    this.names = names;
    this.namer = new Namer((start, end) => names.original(at(start), at(end)));
  }

  private found(node: AnyNode, { written, original }: Name): void {
    this.length += original.length;
    checkTextLength(this.length);
    const end = this.at(node.end);
    const closing =
      written === original
        ? this.names.closing(this.at(node.end - 1), end)
        : undefined;
    this.pieces.push({
      start: this.at(node.start),
      end,
      name: closing ?? (original === "" ? undefined : original),
    });
  }

  private inProperty(node: Property | AssignmentProperty, place: Place): Visit {
    if (isAccessor(node)) {
      this.found(node, this.namer.accessor(place, node));
      return { nodes: [node.key, ...childrenOf(node.value)], place };
    }
    if (node.method) {
      const method = this.namer.member(place, node);
      this.found(node, nameAt(method));
      return { nodes: [node.key], place: method };
    }
    return {
      nodes: [node.key, node.value],
      place:
        node.key.type === "Identifier" && !node.computed
          ? this.namer.member(place, node)
          : place,
    };
  }

  private inMethod(node: MethodDefinition, place: Place): Visit {
    if (isConstructor(node)) {
      return { nodes: [], place };
    }
    const accessor = node.kind === "get" || node.kind === "set";
    const front =
      accessor && node.key.type !== "PrivateIdentifier" ? `${node.kind} ` : "";
    const method = this.namer.member(place, node, front);
    this.found(node, nameAt(method));
    return { nodes: [node.key], place: method };
  }

  private classPlace({ type, id }: Class, place: Place): Place {
    if (!id) {
      return place;
    }
    return type === "ClassDeclaration"
      ? this.namer.declared(id)
      : this.namer.nested(place, id);
  }

  private inside(node: AnyNode, place: Place): Visit {
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      this.found(
        node,
        node.id ? this.namer.ownName(place, node.id) : nameAt(place),
      );
      return { nodes: [], place };
    }
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      const inClass = this.classPlace(node, place);
      this.found(node, classNameAt(inClass));
      return { nodes: childrenOf(node), place: inClass };
    }
    if (node.type === "MethodDefinition") {
      return this.inMethod(node, place);
    }
    if (node.type === "Property") {
      return this.inProperty(node, place);
    }
    if (node.type === "ObjectPattern") {
      return {
        nodes: node.properties.flatMap((property) => childrenOf(property)),
        place,
      };
    }
    return { nodes: childrenOf(node), place: this.placeInside(node, place) };
  }

  private placeInside(node: AnyNode, place: Place): Place {
    if (node.type === "ObjectExpression") {
      return inObject(place);
    }
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
      return this.namer.declared(node.id);
    }
    return node.type === "AssignmentExpression"
      ? this.namer.assigned(place, node)
      : place;
  }

  public collect(root: AnyNode): void {
    const visits: Visit[] = [{ nodes: childrenOf(root), place: NOWHERE }];
    let visit = visits.pop();
    while (visit !== undefined) {
      for (const node of visit.nodes) {
        visits.push(this.inside(node, visit.place));
      }
      visit = visits.pop();
    }
  }
}

const SOURCE_TYPES = ["module", "script"] as const;

export const extractScopes = (
  source: string,
  names: MapNames,
): Scope[] | undefined => {
  const at = positionIn(lineStarts(source));
  for (const sourceType of SOURCE_TYPES) {
    const finder = new FunctionFinder(at, names);
    const parser = parserFor((node) => {
      finder.collect(node);
      prune(node);
    });
    const parsed = Result.try(() => {
      finder.collect(parser.parse(source, { ...PARSE_OPTIONS, sourceType }));
    });
    if (Result.isSuccess(parsed)) {
      return finder.pieces.toSorted(compare);
    }
    if (!(parsed.failure instanceof SyntaxError)) {
      throw parsed.failure;
    }
  }
  return undefined;
};
