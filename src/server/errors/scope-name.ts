// Modified from https://github.com/getsentry/js-source-scopes/blob/0.7.3/src/swc.rs
import type {
  AssignmentExpression,
  Expression,
  Identifier,
  Literal,
  MemberExpression,
  MethodDefinition,
  Pattern,
  PrivateIdentifier,
  Property,
} from "acorn";

export interface Name {
  readonly written: string;
  readonly original: string;
  readonly withoutLast: Name | undefined;
}

export interface Place {
  readonly front: string;
  readonly name: Name;
  readonly glued: boolean;
  readonly anchored: boolean;
}

export type OriginalAt = (start: number, end: number) => string | undefined;

type Key = Pick<Property | MethodDefinition, "key" | "computed">;
type Accessor = Key & Pick<Property, "kind">;

const EMPTY: Name = { written: "", original: "", withoutLast: undefined };
const OBJECT = "<object>.";
const COMPUTED = "<computed>";
const MAX_LENGTH = 1000;

export const NOWHERE: Place = {
  front: "",
  name: EMPTY,
  glued: false,
  anchored: false,
};

const joined = (start: string, end: string): string =>
  start + end.slice(0, Math.max(0, MAX_LENGTH - start.length));

const add = (name: Name, written: string, original = written): Name => ({
  written: joined(name.written, written),
  original: joined(name.original, original),
  withoutLast: name,
});

const inFront = (text: string, name: Name): Name => ({
  ...name,
  written: text + name.written,
  original: text + name.original,
});

const isEmpty = (name: Name): boolean => name.written === "";

const numberText = (value: number): string =>
  value.toLocaleString("en", {
    useGrouping: false,
    maximumSignificantDigits: 21,
  });

const literalText = ({ value, regex, raw }: Literal): string => {
  if (regex) {
    return raw ?? "";
  }
  if (typeof value === "string") {
    return `"${value}"`;
  }
  if (typeof value === "number") {
    return numberText(value);
  }
  return typeof value === "bigint" ? `${value}n` : String(value);
};

export const nameAt = ({ front, name }: Place): Name =>
  isEmpty(name) ? name : inFront(front, name);

export const inObject = (place: Place): Place =>
  place.anchored || place.front.endsWith(OBJECT)
    ? place
    : { ...place, front: place.front + OBJECT };

const joint = ({ name, glued }: Place): Name =>
  isEmpty(name) || glued ? name : add(name, ".");

const startAt = (name: Name, glued = false): Place => ({
  front: "",
  name,
  glued,
  anchored: true,
});

export class Namer {
  private readonly originalAt: OriginalAt;

  public constructor(originalAt: OriginalAt) {
    this.originalAt = originalAt;
  }

  private addWord(name: Name, word: Identifier | PrivateIdentifier): Name {
    const mark = word.type === "PrivateIdentifier" ? "#" : "";
    const original = this.originalAt(word.start, word.end) ?? word.name;
    return add(name, mark + word.name, mark + original);
  }

  private addKey(name: Name, { key, computed }: Key): Name {
    if (computed) {
      return add(name, COMPUTED);
    }
    if (key.type === "Identifier" || key.type === "PrivateIdentifier") {
      return this.addWord(name, key);
    }
    return add(
      name,
      key.type === "Literal" ? `<${literalText(key)}>` : COMPUTED,
    );
  }

  private addAccess(name: Name, access: MemberExpression): Name {
    const { property, computed } = access;
    if (property.type === "PrivateIdentifier") {
      return name;
    }
    if (property.type === "Identifier") {
      return computed
        ? add(this.addWord(add(name, "["), property), "]")
        : this.addWord(add(name, "."), property);
    }
    const inside =
      property.type === "Literal" ? literalText(property) : COMPUTED;
    return add(name, `[${inside}]`);
  }

  private pathOf(target: Pattern): Name | undefined {
    const accesses: MemberExpression[] = [];
    let root: Expression | Pattern | MemberExpression["object"] = target;
    while (root.type === "MemberExpression") {
      accesses.push(root);
      root = root.object;
    }
    if (root.type !== "Identifier" && root.type !== "ThisExpression") {
      return undefined;
    }
    let path =
      root.type === "Identifier"
        ? this.addWord(EMPTY, root)
        : add(EMPTY, "this");
    for (const access of accesses.toReversed()) {
      path = this.addAccess(path, access);
    }
    return path;
  }

  public declared(id: Identifier): Place {
    return startAt(this.addWord(EMPTY, id));
  }

  public nested(place: Place, id: Identifier): Place {
    return { ...place, name: this.addWord(joint(place), id), glued: false };
  }

  public assigned(place: Place, { left }: AssignmentExpression): Place {
    const path = this.pathOf(left);
    return path === undefined
      ? place
      : startAt(path, left.type === "MemberExpression");
  }

  public member(place: Place, key: Key, front = ""): Place {
    return {
      ...place,
      front: front + place.front,
      name: this.addKey(joint(place), key),
      glued: false,
    };
  }

  public accessor(place: Place, property: Accessor): Name {
    const owner = nameAt(place);
    const start = isEmpty(owner) ? owner : add(owner, ".");
    return inFront(`${property.kind} `, this.addKey(start, property));
  }

  public ownName(place: Place, id: Identifier): Name {
    const kept = place.name.withoutLast ?? EMPTY;
    const front = isEmpty(place.name) ? "" : place.front;
    return inFront(front, this.addWord(kept, id));
  }
}

export const classNameAt = (place: Place): Name =>
  isEmpty(place.name) ? place.name : inFront("new ", nameAt(place));
