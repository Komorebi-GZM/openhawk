import { Schema } from "effect";

interface TextProblem {
  readonly code: string;
  readonly detail: string;
}

const LONE_SURROGATE = /\p{Surrogate}/u;

// https://github.com/encode/django-rest-framework/blob/3.18.3/rest_framework/validators.py
const textProblem = (text: string): TextProblem | undefined => {
  if (text.includes("\0")) {
    return {
      code: "null_characters_not_allowed",
      detail: "Null characters are not allowed.",
    };
  }
  const [lone] = LONE_SURROGATE.exec(text) ?? [];
  return lone === undefined
    ? undefined
    : {
        code: "surrogate_characters_not_allowed",
        detail: `Surrogate characters are not allowed: U+${(lone.codePointAt(0) ?? 0).toString(16).toUpperCase()}.`,
      };
};

export const storageProblem = (value: unknown): TextProblem | undefined => {
  const waiting = [value];
  for (const item of waiting) {
    if (typeof item === "string") {
      const problem = textProblem(item);
      if (problem !== undefined) {
        return problem;
      }
    } else if (typeof item === "object" && item !== null) {
      for (const [key, held] of Object.entries(item)) {
        waiting.push(key, held);
      }
    }
  }
  return undefined;
};

export const storable = Schema.makeFilter(
  (value: unknown) => storageProblem(value)?.detail,
);
