import { RE2JS } from "re2js";

// https://github.com/google/re2/blob/2025-11-05/re2/parse.cc#L2054-L2085
const CAPTURE_NAME =
  /(?<=\(\?P?<)[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}]+(?=>)/gu;

const asciiName = (name: string) =>
  Array.from(name, (letter) => letter.codePointAt(0)).join("_");

// Measured with re2js 2.11.0: a compile takes up to 500 bytes for each unit of
// size, so 100,000 units stay near 50 MB of a Worker's 128 MB. That needs our
// patch: re2js also makes a one-pass copy of a pattern that starts with ^, which
// takes up to 9 KB for each unit.
const MOST_CHARACTERS = 1024;
const MOST_UNITS = 100_000;
// A class such as \pL takes up to 6.7 KB. Its copies share that.
const UNICODE_CLASS = /\\p/giu;
const CLASS_UNITS = 13;
// https://github.com/google/re2/blob/2025-11-05/re2/parse.cc#L589-L615
const MOST_COPIES = 1000;

// An optional copy, as in a{0,1000}, takes two units.
// A repeat right after a letter, a dot or a class repeats only that. Any other
// repeat may follow a group, so it counts for the whole pattern.
const REPEAT =
  /(?<single>[\].0-9A-DF-Za-z_])?\{(?<least>\d+)(?:,(?<most>\d*))?\}/gu;

// An empty branch, as in (|a), takes a unit without a character of its own. So
// does a star after something that can be empty, as in (a?)*.
const UNWRITTEN = /(?<=[(:|]|^)(?=[)|]|$)|(?<=[$)*+?^}])\*/gu;

export const unitsOf = (pattern: string): number => {
  let characters = pattern.length + (pattern.match(UNWRITTEN)?.length ?? 0);
  let copies = 1;
  for (const { groups } of pattern.matchAll(REPEAT)) {
    const least = Number(groups?.["least"]);
    const most = Math.max(least, Number(groups?.["most"] ?? 0));
    if (groups?.["single"] === undefined) {
      copies = Math.min(MOST_COPIES, copies * Math.max(1, most));
    } else {
      characters += 2 * most - least;
    }
  }
  const classes = pattern.match(UNICODE_CLASS)?.length ?? 0;
  return characters * copies + classes * CLASS_UNITS;
};

export const refuseLargeRe2 = (patterns: readonly string[]): void => {
  let units = 0;
  for (const pattern of patterns) {
    units +=
      pattern.length > MOST_CHARACTERS
        ? Number.POSITIVE_INFINITY
        : unitsOf(pattern);
  }
  if (units > MOST_UNITS) {
    throw new Error("pattern too large");
  }
};

export const compileRe2 = (pattern: string) => {
  refuseLargeRe2([pattern]);
  return RE2JS.compile(
    pattern.replaceAll(CAPTURE_NAME, (name) => asciiName(name)),
  );
};
