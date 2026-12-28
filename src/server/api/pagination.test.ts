import { describe, expect, it } from "@effect/vitest";

import { pageOf, pageQuery, searchOf } from "./pagination.ts";

const at = (query: string) => new URL(`https://openhawk.test/api/x?${query}`);

describe("limit and offset (https://github.com/encode/django-rest-framework/blob/3.14.0/rest_framework/pagination.py#L399-L415)", () => {
  it.each([
    ["", 100],
    ["limit=7", 7],
    ["limit=5000", 1000],
    ["limit=0", 100],
    ["limit=-1", 100],
    ["limit=10abc", 100],
    ["limit=1.5", 100],
    ["limit=1e2", 100],
    ["limit=%2010", 100],
    ["limit=%2B10", 100],
    ["limit=", 100],
    ["limit=3&limit=9", 3],
  ] as const)("reads %s as limit %d", (query, limit) => {
    expect(pageOf(pageQuery(searchOf(at(query))), 100, 1000).limit).toBe(limit);
  });

  it.each([
    ["", 0],
    ["offset=3", 3],
    ["offset=0", 0],
    ["offset=-1", 0],
    ["offset=10abc", 0],
    ["offset=", 0],
  ] as const)("reads %s as offset %d", (query, offset) => {
    expect(pageOf(pageQuery(searchOf(at(query))), 100, 1000).offset).toBe(
      offset,
    );
  });
});
