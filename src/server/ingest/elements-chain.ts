import { Result } from "effect";

import { jsonBytes } from "../lib/bytes.ts";
import { cleanText } from "../lib/clean-text.ts";
import { MAX_STREAM_ROW_BYTES } from "../storage/stream-record.ts";

const MAX_TEXT = 400;
const MAX_HREF = 2048;
const MAX_CHAIN_ROW_BYTES = MAX_STREAM_ROW_BYTES - 16 * 1024;

const MAX_GROWTH = 2;
const SPARE_BYTES = 4096;

const storedBytes = (value: unknown): number =>
  jsonBytes(JSON.stringify(value));

const DELIMITER_BYTES = String.raw`\\\"`.length;
const SHORT_ESCAPES: ReadonlySet<string> = new Set("\b\t\n\f\r");

const characterBytes = (character: string): number => {
  if (character === '"') {
    return 2 * DELIMITER_BYTES;
  }
  if (character === "\\") {
    return DELIMITER_BYTES;
  }
  const code = character.codePointAt(0) ?? 0;
  if (code < 0x20) {
    return SHORT_ESCAPES.has(character) ? 3 : 7;
  }
  if (code < 0x80) {
    return 1;
  }
  if (code < 0x8_00) {
    return 2;
  }
  return code < 0x1_00_00 ? 3 : 4;
};

const textBytes = (text: string): number => {
  let bytes = 0;
  for (const character of text) {
    bytes += characterBytes(character);
  }
  return bytes;
};

const isSet = (value: unknown): boolean => Boolean(value);

const unreadable = () => new TypeError("Unreadable element");

const fieldsOf = (element: unknown): Readonly<Record<string, unknown>> => {
  if (
    typeof element !== "object" ||
    element === null ||
    Array.isArray(element)
  ) {
    throw unreadable();
  }
  return { ...element };
};

const textOf = (value: unknown): string => {
  if (value === null) {
    throw unreadable();
  }
  return [value].map(String).join("");
};

const cut = (value: unknown, max: number): unknown => {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === "string" || Array.isArray(value)) {
    return value.slice(0, max);
  }
  throw unreadable();
};

const classesOf = (value: unknown): readonly string[] => {
  if (!isSet(value)) {
    return [];
  }
  const classes: unknown = typeof value === "string" ? value.split(" ") : value;
  if (
    !Array.isArray(classes) ||
    !classes.every((name) => typeof name === "string")
  ) {
    throw unreadable();
  }
  return classes.toSorted();
};

const escaped = (text: string) => text.replaceAll('"', String.raw`\"`);

interface ElementParts {
  readonly tag: string;
  readonly classes: readonly string[];
  readonly attributes: readonly (readonly [string, string])[];
}

const partsOf = (element: unknown): ElementParts => {
  const fields = fieldsOf(element);
  const { tag_name: tag, attr__class: sent, attr__id: id } = fields;
  const text = cut(fields["$el_text"], MAX_TEXT);
  const href = cut(fields["attr__href"], MAX_HREF);
  const classes = classesOf(sent);
  const attributes = {
    ...(isSet(text) ? { text } : {}),
    "nth-child": fields["nth_child"] ?? 0,
    "nth-of-type": fields["nth_of_type"] ?? 0,
    ...(isSet(href) ? { href } : {}),
    ...(isSet(id) ? { attr_id: id } : {}),
    ...Object.fromEntries(
      Object.entries(fields).filter(([key]) => key.startsWith("attr__")),
    ),
    ...(Array.isArray(sent) ? { attr__class: classes } : {}),
  };
  return {
    tag: isSet(tag) ? textOf(tag) : "",
    classes,
    attributes: Object.entries(attributes).map(
      ([key, value]) => [key, textOf(value)] as const,
    ),
  };
};

const partsBytes = ({ tag, classes, attributes }: ElementParts): number => {
  let bytes = textBytes(tag) + 2;
  for (const name of classes) {
    bytes += textBytes(name) + 1;
  }
  for (const [key, value] of attributes) {
    bytes += textBytes(key) + textBytes(value) + 1 + 2 * DELIMITER_BYTES;
  }
  return bytes;
};

const elementText = ({ tag, classes, attributes }: ElementParts): string => {
  const names = classes.map((name) => `.${name.replaceAll('"', "")}`).join("");
  const pairs = attributes
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${escaped(key)}="${escaped(value)}"`)
    .join("");
  return `${tag}${names}:${pairs}`;
};

const chainOf = (
  elements: readonly unknown[],
  maxBytes: number,
): string | undefined => {
  const all: ElementParts[] = [];
  let bytes = 0;
  for (const element of elements) {
    const parts = partsOf(element);
    bytes += partsBytes(parts);
    if (bytes > maxBytes) {
      return undefined;
    }
    all.push(parts);
  }
  return cleanText(all.map((parts) => elementText(parts)).join(";"));
};

export const withElementsChain = (
  properties: Record<string, unknown>,
): Record<string, unknown> => {
  const { $elements: elements, ...rest } = properties;
  if (
    isSet(rest["$elements_chain"]) ||
    !Array.isArray(elements) ||
    elements.length === 0
  ) {
    return properties;
  }
  const maxBytes = Math.min(
    MAX_GROWTH * storedBytes(elements) + SPARE_BYTES,
    MAX_CHAIN_ROW_BYTES,
  );
  const chain = Result.getOrUndefined(
    Result.try(() => chainOf(elements, maxBytes)),
  );
  const built = { ...rest, $elements_chain: chain };
  return chain !== undefined && storedBytes(built) <= MAX_CHAIN_ROW_BYTES
    ? built
    : properties;
};
