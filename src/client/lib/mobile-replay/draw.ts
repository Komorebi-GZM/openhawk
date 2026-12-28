import type { Css } from "./styles.ts";
import {
  css,
  imageUrl,
  look,
  placeholder,
  ring,
  spinner,
  starRow,
  stars,
  thumb,
  track,
} from "./styles.ts";
import type { Wireframe } from "./wireframe.ts";
import { wireframesIn } from "./wireframe.ts";

const ELEMENT = 2;
const TEXT = 3;

interface TextNode {
  readonly type: typeof TEXT;
  readonly id: number;
  readonly textContent: string;
}

export interface ElementNode {
  readonly type: typeof ELEMENT;
  readonly id: number;
  readonly tagName: string;
  readonly attributes: Readonly<Record<string, string | number | true>>;
  readonly childNodes: readonly DrawnNode[];
}

export type DrawnNode = TextNode | ElementNode;

export const FIRST_ID_ABOVE_SDK_IDS = 2 ** 52;
let lastId = FIRST_ID_ABOVE_SDK_IDS + 100;
const newId = (): number => {
  lastId += 1;
  return lastId;
};

export const text = (textContent: string): TextNode => ({
  type: TEXT,
  id: newId(),
  textContent,
});

export const element = (
  tagName: string,
  attributes: ElementNode["attributes"],
  childNodes: readonly DrawnNode[] = [],
  id: number = newId(),
): ElementNode => ({ type: ELEMENT, id, tagName, attributes, childNodes });

type Children = readonly DrawnNode[];
type Draw = (wireframe: Wireframe, children: Children) => ElementNode;

const div = ({ id }: Wireframe, style: Css, childNodes: Children = []) =>
  element("div", { style: css(style) }, childNodes, id);

const words = (value: string | number | undefined): Children =>
  value === undefined || value === "" ? [] : [text(String(value))];

const when = (name: string, on: boolean | undefined) =>
  on === true ? { [name]: true as const } : {};

const MAX_STARS = 100;

const doneOf = ({ value, max = 1 }: Wireframe): number | null =>
  typeof value === "number" && max > 0
    ? Math.min(Math.max(value / max, 0), 1)
    : null;

const rating: Draw = (wireframe) => {
  const count = Math.min(Math.max(wireframe.max ?? 0, 0), MAX_STARS);
  return div(wireframe, stars(wireframe), [
    element(
      "span",
      { style: css(starRow(wireframe, doneOf(wireframe) ?? 0)) },
      [text("★".repeat(count))],
    ),
  ]);
};

const progress: Draw = (wireframe, children) => {
  const done = doneOf(wireframe);
  if (wireframe.style?.bar === "rating") {
    return rating(wireframe, children);
  }
  if (wireframe.style?.bar === "circular") {
    return div(
      wireframe,
      done === null ? spinner(wireframe) : ring(wireframe, done),
    );
  }
  return element(
    "progress",
    { style: css(look(wireframe)), ...(done === null ? {} : { value: done }) },
    [],
    wireframe.id,
  );
};

const choice: Draw = (wireframe) =>
  element(
    "label",
    { style: css({ ...look(wireframe), "white-space": "nowrap" }) },
    [
      element("input", {
        type: wireframe.inputType ?? "",
        ...when("checked", wireframe.checked),
        ...when("disabled", wireframe.disabled),
      }),
      ...words(wireframe.label),
    ],
    wireframe.id,
  );

const control = (wireframe: Wireframe) => ({
  style: css(look(wireframe)),
  ...when("disabled", wireframe.disabled),
});

const button: Draw = (wireframe, children) =>
  element(
    "button",
    control(wireframe),
    [...words(wireframe.value), ...children],
    wireframe.id,
  );

const select: Draw = (wireframe) =>
  element(
    "select",
    control(wireframe),
    (wireframe.options ?? []).map((option) =>
      element("option", when("selected", option === wireframe.value), [
        text(option),
      ]),
    ),
    wireframe.id,
  );

const toggle: Draw = (wireframe) =>
  div(
    wireframe,
    { ...look(wireframe), display: "flex", "align-items": "center" },
    [
      ...words(wireframe.label),
      element("div", { style: css(track(wireframe)) }, [
        element("div", { style: css(thumb(wireframe)) }),
      ]),
    ],
  );

const field: Draw = (wireframe) =>
  element(
    "input",
    {
      ...control(wireframe),
      type: wireframe.inputType === "password" ? "password" : "text",
      value: String(wireframe.value ?? ""),
    },
    [],
    wireframe.id,
  );

const INPUTS = new Map<string | undefined, Draw>([
  ["button", button],
  ["checkbox", choice],
  ["radio", choice],
  ["toggle", toggle],
  ["progress", progress],
  ["select", select],
]);

const input: Draw = (wireframe, children) =>
  (INPUTS.get(wireframe.inputType) ?? field)(wireframe, children);

const paragraph: Draw = (wireframe, children) =>
  div(wireframe, { ...look(wireframe), overflow: "hidden" }, [
    ...words(wireframe.text),
    ...children,
  ]);

const stand = (wireframe: Wireframe, label: string, children: Children = []) =>
  div(wireframe, placeholder(wireframe), [...words(label), ...children]);

const image: Draw = (wireframe) =>
  wireframe.base64 === undefined
    ? stand(wireframe, "Image")
    : element(
        "img",
        { style: css(look(wireframe)), src: imageUrl(wireframe.base64) },
        [],
        wireframe.id,
      );

const bar: Draw = (wireframe) =>
  div(wireframe, { ...look(wireframe), "z-index": "1" });

const box: Draw = (wireframe, children) =>
  div(wireframe, look(wireframe), children);

const VIEWS = new Map<string | undefined, Draw>([
  ["input", input],
  ["text", paragraph],
  ["image", image],
  ["screenshot", image],
  ["web_view", (wireframe) => stand(wireframe, wireframe.url ?? "Web view")],
  [
    "placeholder",
    (wireframe, children) =>
      stand(wireframe, wireframe.label ?? "Placeholder", children),
  ],
  ["status_bar", bar],
  ["navigation_bar", bar],
]);

export const drawAll = (
  values: readonly unknown[] | undefined,
): readonly ElementNode[] =>
  wireframesIn(values).map((wireframe) =>
    (VIEWS.get(wireframe.type) ?? box)(
      wireframe,
      drawAll(wireframe.childWireframes),
    ),
  );
