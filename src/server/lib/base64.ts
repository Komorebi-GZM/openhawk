import { Base64 } from "effect/encoding";

const ASCII_WHITESPACE = /[\t\n\f\r ]/gu;
const QUANTUM = 4;

export const decodeForgivingBase64 = (text: string) => {
  const stripped = text.replaceAll(ASCII_WHITESPACE, "");
  return Base64.decode(
    stripped.includes("=")
      ? stripped
      : stripped.padEnd(Math.ceil(stripped.length / QUANTUM) * QUANTUM, "="),
  );
};
