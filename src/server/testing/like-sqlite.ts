import type { DatabaseSync } from "node:sqlite";

const WILDCARDS = new Map([
  ["%", ".*"],
  ["_", "."],
]);

const likeRegex = (pattern: string, flags: string) =>
  new RegExp(
    `^${pattern.replaceAll(
      /\\?[^]/gu,
      (part) =>
        WILDCARDS.get(part) ??
        part
          .replace(/^\\(?=[^])/u, "")
          .replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`),
    )}$`,
    `su${flags}`,
  );

export const registerLike = (db: DatabaseSync) => {
  for (const [operator, flags] of [
    ["like", ""],
    ["glob", "i"],
  ] as const) {
    db.function(operator, (pattern, text) =>
      pattern === null || text === null
        ? null
        : Number(likeRegex(String(pattern), flags).test(String(text))),
    );
  }
};
