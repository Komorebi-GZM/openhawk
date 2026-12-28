// Adapted from https://github.com/PostHog/posthog-foss/blob/e7c708656764ec5d10184904fcf3ee5e1dc626dd/posthog/models/element/element.py
const MAX_ELEMENTS = 1000;

const closingQuote = (text: string, from: number): number => {
  let at = text.indexOf('"', from);
  while (at !== -1 && text[at - 1] === "\\") {
    at = text.indexOf('"', at + 1);
  }
  return at;
};

const elementTexts = (chain: string): readonly string[] => {
  const texts: string[] = [];
  const edge = /[\s;"]/gu;
  const last = chain.length - 1;
  let start = 0;
  let canClose = true;
  const end = (at: number) => {
    if (at > start) {
      texts.push(chain.slice(start, at));
    }
    start = at + 1;
  };
  while (texts.length < MAX_ELEMENTS) {
    const at = edge.exec(chain)?.index;
    if (at === undefined) {
      end(chain.length);
      return texts;
    }
    let closing = -1;
    if (chain[at] === '"') {
      closing = canClose ? closingQuote(chain, at + 1) : -1;
      if (closing === -1 && at < last && chain.endsWith(String.raw`\"`)) {
        closing = last;
      }
      canClose &&= closing !== -1;
    }
    if (closing === -1) {
      end(at);
    } else {
      edge.lastIndex = closing + 1;
    }
  }
  return texts;
};

const partsOf = (element: string) => {
  const lines = element.replace(/\n$/u, "").split("\n");
  for (const line of lines) {
    const at = line.search(/:[\w-]*=/u);
    if (at !== -1) {
      return { tag: line.slice(0, at), attributes: line.slice(at + 1) };
    }
  }
  return { tag: lines.at(-1) ?? "", attributes: "" };
};

const attributesOf = (text: string) => {
  const attributes = new Map<string, string>();
  let start = 0;
  for (;;) {
    const equals = text.indexOf('="', start);
    const closing = equals === -1 ? -1 : closingQuote(text, equals + 2);
    if (closing === -1) {
      return attributes;
    }
    attributes.set(text.slice(start, equals), text.slice(equals + 2, closing));
    start = closing + 1;
  }
};

const PROMOTED = new Set([
  "text",
  "href",
  "attr_id",
  "nth-child",
  "nth-of-type",
]);

const integer = (text = "") => {
  const number = /^\s*[-+]?\d+\s*$/u.test(text) ? Number(text) : null;
  return Number.isSafeInteger(number) ? number : null;
};

export const elementsOf = (chain: string) =>
  elementTexts(chain).map((element, order) => {
    const { tag, attributes: text } = partsOf(element);
    const [name = "", ...classes] = tag.split(".");
    const attributes = attributesOf(text);
    return {
      event: null,
      text: attributes.get("text") ?? null,
      tag_name: tag === "" ? null : name,
      attr_class:
        classes.length === 0 ? null : classes.filter((each) => each !== ""),
      href: attributes.get("href") ?? null,
      attr_id: attributes.get("attr_id") ?? null,
      nth_child: integer(attributes.get("nth-child")),
      nth_of_type: integer(attributes.get("nth-of-type")),
      attributes: Object.fromEntries(
        [...attributes].filter(([key]) => key !== "" && !PROMOTED.has(key)),
      ),
      order,
    };
  });
