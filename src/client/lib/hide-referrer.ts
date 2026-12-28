import { Predicate } from "effect";

const HEX_DIGIT = /[a-f]/u;

// https://www.w3.org/TR/css-syntax-3/#consume-escaped-code-point
const cssLetter = (letter: string): string => {
  const codes = [letter, letter.toUpperCase()].map((each) =>
    each.codePointAt(0)?.toString(16),
  );
  const escapes = [
    String.raw`0{0,4}(?:${codes.join("|")})(?:\r\n|\s)?`,
    ...(HEX_DIGIT.test(letter) ? [] : [letter]),
  ];
  return String.raw`(?:${letter}|\\(?:${escapes.join("|")}))`;
};

const CSS_REFERRER_POLICY = new RegExp(
  String.raw`${Array.from("referrer-policy", (letter) => cssLetter(letter)).join("")}\([^()]*\)?`,
  "giu",
);

// https://github.com/rrweb-io/rrweb/blob/master/packages/rrweb-snapshot/src/rebuild.ts
const CSS_SPLIT = "/* rr_split */";

const elementsIn = (root: ParentNode): readonly Element[] => {
  const elements = [...root.querySelectorAll("*")];
  const hidden = elements.flatMap((element) =>
    element instanceof HTMLTemplateElement ? elementsIn(element.content) : [],
  );
  return [...elements, ...hidden];
};

const textOf = (value: unknown): string => {
  if (Array.isArray(value)) {
    return value.map((item) => textOf(item)).join(",");
  }
  return Predicate.isString(value) || Predicate.isNumber(value)
    ? String(value)
    : "";
};

const isReferrer = (value: unknown): boolean =>
  textOf(value).toLowerCase() === "referrer";

const hideInCss = (text: string): string =>
  text.replaceAll(CSS_REFERRER_POLICY, "/**/");

const hideInSplitCss = (text: string): string => {
  const [first = "", ...rest] = text.split(CSS_SPLIT);
  const whole = [first, ...rest].join("");
  const hidden = hideInCss(whole);
  const isUneven = rest.some((part) => part === "" || part.startsWith("x"));
  return hidden === whole && !isUneven ? text : hidden;
};

const hideInText = (name: string, text: string): string => {
  if (name === "_csstext") {
    return hideInSplitCss(text);
  }
  if (name !== "srcdoc") {
    return hideInCss(text);
  }
  const page = new DOMParser().parseFromString(text, "text/html");
  const before = page.documentElement.outerHTML;
  for (const element of elementsIn(page)) {
    element.removeAttribute("referrerpolicy");
    if (
      element.localName === "meta" &&
      isReferrer(element.getAttribute("name"))
    ) {
      element.removeAttribute("name");
    }
    for (const attribute of element.attributes) {
      attribute.value = hideInText(attribute.name, attribute.value);
    }
    if (element.localName === "style") {
      element.textContent = hideInText("style", element.textContent);
    }
  }
  const after = page.documentElement.outerHTML;
  const doctype = page.doctype === null ? "" : "<!doctype html>";
  return after === before ? text : hideInText(name, doctype + after);
};

const isOtherThanMeta = (node: object): boolean =>
  "tagName" in node &&
  typeof node.tagName === "string" &&
  node.tagName.toLowerCase() !== "meta";

export const hideReferrer = (
  value: unknown,
  keepsName = false,
  isNode = false,
): void => {
  if (!Predicate.isObjectOrArray(value)) {
    return;
  }
  for (const key of Object.keys(value)) {
    const field: unknown = Reflect.get(value, key);
    const name = key.toLowerCase();
    if (
      name === "referrerpolicy" ||
      (name === "name" && !keepsName && isReferrer(field))
    ) {
      Reflect.deleteProperty(value, key);
    } else if (
      Predicate.isObjectOrArray(field) &&
      !(name === "srcdoc" && Array.isArray(field))
    ) {
      hideReferrer(
        field,
        key === "attributes" && isNode && isOtherThanMeta(value),
        key === "node" ||
          key === "childNodes" ||
          (isNode && Array.isArray(value)),
      );
    } else if (typeof field === "string" || Array.isArray(field)) {
      const shown = hideInText(name, textOf(field));
      if (shown !== field) {
        Reflect.set(value, key, shown);
      }
    }
  }
};

const FULL_SNAPSHOT = 2;
const INCREMENTAL_SNAPSHOT = 3;
const MUTATION = 0;
const TEXT = 3;
const STYLES: ReadonlySet<string> = new Set(["style", "link"]);

const fieldOf = (value: unknown, key: string): unknown =>
  Predicate.hasProperty(value, key) ? value[key] : undefined;

const listOf = (value: unknown, key: string): readonly unknown[] => {
  const list = fieldOf(value, key);
  return Array.isArray(list) ? list : [];
};

const setApart = (value: unknown, key: string): void => {
  const text = fieldOf(value, key);
  if (Predicate.isObject(value) && typeof text === "string") {
    Reflect.set(value, key, `/**/${text}/**/`);
  }
};

export const separateStyleTexts = (
  events: readonly { readonly type: number; readonly data?: unknown }[],
): void => {
  const styles = new Set<unknown>();
  const texts = new Set<unknown>();
  const findStyles = (node: unknown): void => {
    if (STYLES.has(textOf(fieldOf(node, "tagName")).toLowerCase())) {
      styles.add(fieldOf(node, "id"));
    }
    for (const child of listOf(node, "childNodes")) {
      findStyles(child);
    }
  };
  const separate = (node: unknown, parentId: unknown): void => {
    if (fieldOf(node, "type") === TEXT && styles.has(parentId)) {
      texts.add(fieldOf(node, "id"));
      setApart(node, "textContent");
    }
    for (const child of listOf(node, "childNodes")) {
      separate(child, fieldOf(node, "id"));
    }
  };
  for (const { type, data } of events) {
    if (type === FULL_SNAPSHOT) {
      styles.clear();
      texts.clear();
      findStyles(fieldOf(data, "node"));
      separate(fieldOf(data, "node"), null);
    } else if (
      type === INCREMENTAL_SNAPSHOT &&
      fieldOf(data, "source") === MUTATION
    ) {
      const adds = listOf(data, "adds");
      for (const added of adds) {
        findStyles(fieldOf(added, "node"));
      }
      for (const added of adds) {
        separate(fieldOf(added, "node"), fieldOf(added, "parentId"));
      }
      for (const change of listOf(data, "texts")) {
        if (texts.has(fieldOf(change, "id"))) {
          setApart(change, "value");
        }
      }
    }
  }
};
