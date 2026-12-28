import { expect, it } from "vitest";

import { symbolicate } from "./symbolicate.ts";

const frame = (chunk: string) => ({
  platform: "web:javascript",
  chunk_id: chunk,
  lineno: 1,
  colno: 1,
});

const sent = (frames: readonly object[]) => ({
  $lib: "posthog-flutter",
  $lib_version: "5.9.0",
  $exception_list: [{ type: "Error", stacktrace: { type: "raw", frames } }],
});

it("maps the end of a deep stack where it crashed, also when an old SDK sent it first", () => {
  const start = Array.from({ length: 100 }, () => frame("start"));
  const failed = {
    resolved: false,
    resolve_failure: "No source map",
  };
  expect(
    symbolicate(sent([frame("crash"), ...start]), () => "No source map"),
  ).toEqual(
    sent([
      { ...frame("crash"), ...failed },
      ...Array.from({ length: 99 }, () => ({ ...frame("start"), ...failed })),
      frame("start"),
    ]),
  );
});
