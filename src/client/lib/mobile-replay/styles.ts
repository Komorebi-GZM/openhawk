import type { Style, Wireframe } from "./wireframe.ts";

const BACKGROUND = "#f3f4ef";
const FOREGROUND = "#35373e";
const HATCH = `repeating-linear-gradient(135deg, transparent 0 8px, #0001 8px 16px)`;

export type Css = Readonly<Record<string, string | undefined>>;

export const css = (rules: Css): string =>
  Object.entries(rules)
    .flatMap(([name, value]) =>
      value === undefined ? [] : [`${name}:${value}`],
    )
    .join(";");

const px = (value: number | string | undefined): string | undefined =>
  value === undefined || Number.isNaN(Number(value))
    ? value?.toString()
    : `${value}px`;

export const imageUrl = (image: string): string => {
  const line = image.replaceAll(/[\r\n\f]/gu, "");
  return line.startsWith("data:image/")
    ? line
    : `data:image/png;base64,${line}`;
};

const quoted = (url: string): string =>
  `'${url.replaceAll(/['\\]/gu, String.raw`\$&`)}'`;

const place = ({ x = 0, y = 0, width, height }: Wireframe): Css => ({
  position: "fixed",
  left: px(x),
  top: px(y),
  width: px(width),
  height: px(height),
});

const border = ({ borderWidth, borderRadius, borderColor }: Style): Css => ({
  "border-width": px(borderWidth),
  "border-radius": px(borderRadius),
  "border-color": borderColor,
  "border-style":
    (borderWidth ?? borderRadius ?? borderColor) === undefined
      ? undefined
      : "solid",
});

const background = ({ backgroundColor, backgroundImage }: Style): Css => ({
  "background-color": backgroundColor,
  ...(backgroundImage === undefined
    ? {}
    : {
        "background-image": `url(${quoted(imageUrl(backgroundImage))})`,
        "background-size": "contain",
        "background-repeat": "no-repeat",
      }),
});

const ACROSS = new Map([
  ["left", "flex-start"],
  ["center", "center"],
  ["right", "flex-end"],
]);
const DOWN = new Map([
  ["top", "flex-start"],
  ["center", "center"],
  ["bottom", "flex-end"],
]);

const layout = (style: Style): Css => ({
  display:
    (style.horizontalAlign ?? style.verticalAlign) === undefined
      ? undefined
      : "flex",
  "justify-content": ACROSS.get(style.horizontalAlign ?? ""),
  "align-items": DOWN.get(style.verticalAlign ?? ""),
  "padding-top": px(style.paddingTop),
  "padding-right": px(style.paddingRight),
  "padding-bottom": px(style.paddingBottom),
  "padding-left": px(style.paddingLeft),
  "font-size": px(style.fontSize),
  "font-family": style.fontFamily,
});

export const look = (wireframe: Wireframe): Css => {
  const { style = {} } = wireframe;
  return {
    ...place(wireframe),
    ...background(style),
    ...border(style),
    ...layout(style),
    color: style.color,
  };
};

export const placeholder = (wireframe: Wireframe): Css => ({
  ...look(wireframe),
  display: "flex",
  "justify-content": "center",
  "align-items": "center",
  color: wireframe.style?.color ?? FOREGROUND,
  "background-color": wireframe.style?.backgroundColor ?? BACKGROUND,
  "background-image": HATCH,
});

const colorOf = ({ style }: Wireframe) => style?.color ?? FOREGROUND;

export const spinner = (wireframe: Wireframe): Css => ({
  ...place(wireframe),
  border: `4px solid ${colorOf(wireframe)}`,
  "border-top-color": BACKGROUND,
  "border-radius": "50%",
  animation: "spin 2s linear infinite",
});

export const ring = (wireframe: Wireframe, done: number): Css => ({
  ...place(wireframe),
  "border-radius": "50%",
  background: `radial-gradient(closest-side, white 80%, transparent 0), conic-gradient(${colorOf(wireframe)} ${done * 100}%, ${wireframe.style?.backgroundColor ?? BACKGROUND} 0)`,
});

export const stars = (wireframe: Wireframe): Css => ({
  ...place(wireframe),
  "font-size": px(wireframe.height),
  "line-height": "1",
  "white-space": "nowrap",
});

export const starRow = (wireframe: Wireframe, done: number): Css => ({
  background: `linear-gradient(90deg, ${colorOf(wireframe)} ${done * 100}%, #0003 0) text`,
  color: "transparent",
});

const switchColor = ({ checked, style }: Wireframe) =>
  checked === true ? (style?.color ?? "#1d4aff") : "#8f8f8f";

export const track = (wireframe: Wireframe): Css => ({
  position: "relative",
  "margin-left": "auto",
  width: "34px",
  height: "20px",
  "border-radius": "10px",
  "background-color": switchColor(wireframe),
});

export const thumb = ({ checked }: Wireframe): Css => ({
  position: "absolute",
  top: "2px",
  [checked === true ? "right" : "left"]: "2px",
  width: "16px",
  height: "16px",
  "border-radius": "50%",
  "background-color": "white",
});

export const keyboardPlace = (
  payload: Pick<Wireframe, "x" | "y" | "width" | "height">,
): Css => ({
  position: "fixed",
  ...((payload.x ?? payload.y) === undefined
    ? { bottom: "0" }
    : { left: px(payload.x ?? 0), top: px(payload.y ?? 0) }),
  width: px(payload.width) ?? "100vw",
  height: px(payload.height),
  display: "flex",
  "justify-content": "center",
  "align-items": "center",
  color: FOREGROUND,
  "background-color": BACKGROUND,
  "background-image": HATCH,
  "z-index": "2",
});

export const PAGE_CSS = `
* { box-sizing: border-box; }
html, body { margin: 0; width: 100vw; height: 100vh; font-family: sans-serif; }
button, input, select { font: inherit; margin: 0; padding: 0; border: 0; background: transparent; }
@keyframes spin { to { transform: rotate(360deg); } }
`;
