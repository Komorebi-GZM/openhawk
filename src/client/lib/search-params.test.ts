import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import {
  optionalParam,
  pageParam,
  sizeParam,
  textParam,
} from "./search-params.ts";

const Search = Schema.toStandardSchemaV1(
  Schema.Struct({
    status: optionalParam(Schema.Literals(["active", "all"])),
    page: pageParam,
    size: sizeParam,
    q: textParam,
  }),
);

const validate = (input: unknown) => Search["~standard"].validate(input);

describe("search params", () => {
  it("keeps good values and reads numbers given as text", () => {
    expect(validate({ status: "all", page: "2", size: 50, q: 123 })).toEqual({
      value: { status: "all", page: 2, size: 50, q: "123" },
    });
  });

  it("drops a bad value instead of failing the route", () => {
    expect(
      validate({ status: "bogus", page: "abc", size: 30, q: null }),
    ).toEqual({
      value: {
        status: undefined,
        page: undefined,
        size: undefined,
        q: undefined,
      },
    });
  });
});
