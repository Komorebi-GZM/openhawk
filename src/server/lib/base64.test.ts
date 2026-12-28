import { describe, expect, it } from "@effect/vitest";
import { Result } from "effect";

import { decodeForgivingBase64 } from "./base64.ts";

const viaAtob = (text: string): string | undefined =>
  Result.getOrUndefined(Result.try(() => atob(text)));

const viaEffect = (text: string): string | undefined =>
  Result.getOrUndefined(
    Result.map(decodeForgivingBase64(text), (bytes) =>
      String.fromCodePoint(...bytes),
    ),
  );

const long = btoa("x".repeat(200));

describe("decodeForgivingBase64", () => {
  it.each([
    "",
    "YQ==",
    "YQ",
    "YWI",
    "YWI=",
    "YQ=",
    "Y",
    "Y===",
    "====",
    "YQ==YQ==",
    "=YWJ",
    "Y Q = =",
    "\tYW\nJj\fZA\r==",
    " YWJj ",
    "YQ\v==",
    "Y Q==",
    "YR==",
    "YWJ-",
    "YWJ_",
    "YW*j",
    "Ã©Ã©",
    long,
    long.slice(0, -2),
    `${long.slice(0, 64)} ${long.slice(64)}`,
  ])("reads %j as atob does", (text) => {
    expect(viaEffect(text)).toStrictEqual(viaAtob(text));
  });
});
