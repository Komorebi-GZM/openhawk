import type { HawkQLResult } from "./execute.ts";

type Result = Pick<HawkQLResult, "columns" | "results">;

const MAX_VALUE = 400;
const MAX_PREVIEW = 40_000;
const NOTE_ROOM = 300;

const characters = new Intl.Segmenter();

const json = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("\u0085", String.raw`\u0085`)
    .replaceAll("\u2028", String.raw`\u2028`)
    .replaceAll("\u2029", String.raw`\u2029`);

export const fullText = ({ columns, results }: Result): string =>
  [columns, ...results].map((values) => json(values)).join("\n");

const shortened = (value: unknown): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= MAX_VALUE) {
    return json(value);
  }
  const end = characters.segment(text).containing(MAX_VALUE)?.index;
  const start = text.slice(0, end);
  return `${json(start)} (first ${start.length} of ${text.length} characters)`;
};

export const previewText = (result: Result): string => {
  const lines: string[] = [];
  let room = MAX_PREVIEW - NOTE_ROOM;
  for (const values of [result.columns, ...result.results]) {
    const line = `[${values.map((value) => shortened(value)).join(",")}]`;
    room -= line.length + 1;
    if (room < 0) {
      break;
    }
    lines.push(line);
  }
  const preview = lines.join("\n");
  if (preview === fullText(result)) {
    return preview;
  }
  const header = lines.length === 0 ? "no column names" : "the column names";
  const rows = Math.max(lines.length - 1, 0);
  return [
    ...lines,
    `This preview shows ${header} and ${rows} of ${result.results.length} returned rows. Values over ${MAX_VALUE} characters are shortened. Set truncate: false to see everything.`,
  ].join("\n");
};
