import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { checkLakeQuery } from "../../cloud/lake/lake-query.ts";
import { loadParser } from "../../cloud/sql/check-query.ts";
import type { PackBase, PackPlan } from "./compile/pack.ts";
import { compiled, ENV, rejection, withScope } from "./compile/testing.ts";
import { ty } from "./compile/types.ts";
import { resultType } from "./result-types.ts";
import { bookshopQuery } from "./testing/bookshop-queries.ts";
import type { Cell } from "./unpack.ts";
import { PACK_CAPS, unpack } from "./unpack.ts";

beforeAll(() => loadParser());

const PROJECT = ENV.projectId;

const hex = (value: string): string =>
  [...new TextEncoder().encode(value)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const field = (value: Cell, base: PackBase): string => {
  if (value === null) {
    return "~";
  }
  return base === "string" ? hex(String(value)) : String(value);
};

const element = (
  row: readonly Cell[],
  plan: PackPlan,
  scope: readonly string[] = [String(PROJECT), String(PROJECT), "3"],
): string =>
  [
    ...row.map((value, index) =>
      field(value, plan.columns[index]?.base ?? "string"),
    ),
    ...scope,
  ].join(":");

const bucket = (elements: readonly string[]) => ({
  c0: "ab",
  c1: elements.join(","),
  c2: elements.length,
  _p0: PROJECT,
  _p1: PROJECT,
  _n: elements.length,
});

const PLAN: PackPlan = {
  columns: [
    { label: "shop", base: "string", ty: ty("string") },
    { label: "copies", base: "float", ty: ty("float") },
    { label: "n", base: "integer", ty: ty("integer") },
    { label: "paid", base: "boolean", ty: ty("boolean") },
  ],
  order: [{ index: 1, direction: "desc", nulls: "first" }],
  limit: 1000,
  offset: 0,
  probe: false,
};

const attempt = (
  buckets: readonly Readonly<Record<string, unknown>>[],
  plan = PLAN,
) => unpack(PROJECT, plan, buckets);

const rows = (
  buckets: readonly Readonly<Record<string, unknown>>[],
  plan = PLAN,
) => attempt(buckets, plan);

const failure = (
  buckets: readonly Readonly<Record<string, unknown>>[],
  plan = PLAN,
) =>
  Effect.map(
    Effect.flip(attempt(buckets, plan)),
    (error) => `${error.status} ${error.code}`,
  );

describe("a query past Basin's row cap", () => {
  it("packs a rollup by shop and day into md5 buckets under one LIMIT", () => {
    const result = compiled(
      bookshopQuery("copiesByShopDay", 40).replace(
        "GROUP BY shop, day",
        "GROUP BY shop, day ORDER BY shop, day",
      ),
    );
    expect(result.pack?.columns.map((column) => column.base)).toEqual([
      "string",
      "string",
      "float",
    ]);
    expect(result.pack?.order).toEqual([
      { index: 0, direction: "asc", nulls: "last" },
      { index: 1, direction: "asc", nulls: "last" },
    ]);
    expect(result.pack?.limit).toBe(50_000);
    expect(result.sql).toMatch(
      /^SELECT substr\(md5\("t\d+"\."e"\), 1, 2\) AS "c0", string_agg\("t\d+"\."e", ','\) AS "c1", count\(\*\) AS "c2", min\("t\d+"\."_p0"\) AS "_p0"/u,
    );
    expect(result.sql).toContain(
      `concat(coalesce(encode("t2"."c0", 'hex'), '~'), ':', coalesce(encode("t2"."c1", 'hex'), '~'), ':', coalesce(CAST("t2"."c2" AS VARCHAR), '~'), ':', coalesce(CAST("t2"."_p0" AS VARCHAR), '~')`,
    );
    expect(result.sql.endsWith(" LIMIT 257")).toBe(true);
    expect(result.sql).not.toContain("ORDER BY");
    expect(result.columns.map((column) => column.internal)).toEqual([
      "c0",
      "c1",
      "c2",
    ]);
    expect(checkLakeQuery(withScope(result.sql))).toBeUndefined();
  });

  it("keeps the type of each column", () => {
    const { pack } = compiled(
      "select event, count() > 1 as many, toBool(1) as word, max(properties.plan) as plan from events group by event limit 20000",
    );
    expect(pack?.columns.map((column) => resultType(column.ty, "UTC"))).toEqual(
      ["String", "UInt8", "Nullable(Bool)", "Nullable(String)"],
    );
  });

  it.each([
    "select event, count() as c from events group by event order by c + 1 limit 20000",
  ])("refuses to pack %s", (query) => {
    expect(rejection(query)).toBe("limit_too_large");
  });

  it("orders by the column the name means, not a property with that name", () => {
    expect(
      compiled(
        "select properties.uuid, uuid from events order by uuid limit 20000",
      ).pack?.order,
    ).toEqual([{ index: 1, direction: "asc", nulls: "last" }]);
    expect(
      rejection("select properties.uuid from events order by uuid limit 20000"),
    ).toBe("limit_too_large");
  });

  it("keeps string_agg to itself", () => {
    expect(rejection("select string_agg(event, ',') from events")).toBe(
      "unknown_function",
    );
  });
});

describe("unpack", () => {
  it.effect("round-trips text, exact numbers and NULLs, and re-sorts", () =>
    Effect.gen(function* test() {
      const packed: Cell[][] = [
        ["shop-a", 0.1, 1, true],
        ["", null, "9007199254740993", false],
        [null, 1e-7, -2, null],
        ["ẞ 🦔 :,~", 123_456.789, 0, true],
      ];
      expect(
        yield* rows([
          bucket(packed.slice(0, 2).map((row) => element(row, PLAN))),
          bucket(packed.slice(2).map((row) => element(row, PLAN))),
        ]),
      ).toEqual([
        ["", null, "9007199254740993", false],
        ["ẞ 🦔 :,~", 123_456.789, 0, true],
        ["shop-a", 0.1, 1, true],
        [null, 1e-7, -2, null],
      ]);
    }),
  );

  it.effect("orders ties by every column and text by code point", () =>
    Effect.gen(function* test() {
      const plan: PackPlan = { ...PLAN, order: [] };
      const texts = ["b", "a", "\u{1F994}", "\uFFFD"];
      const sorted = yield* rows(
        [bucket(texts.map((text) => element([text, 1, 1, true], plan)))],
        plan,
      );
      expect(sorted.map((row) => row[0])).toEqual([
        "a",
        "b",
        "\uFFFD",
        "\u{1F994}",
      ]);
    }),
  );

  it.effect("renders a non-finite float as null, as Basin's JSON does", () =>
    Effect.gen(function* test() {
      const infinite = element(["x", null, 1, true], PLAN).replace(
        ":~:",
        ":inf:",
      );
      expect((yield* rows([bucket([infinite])]))[0]?.[1]).toBeNull();
    }),
  );

  it.effect("accepts an aggregate over no rows, and nothing foreign", () =>
    Effect.gen(function* test() {
      const empty = element(["x", 1, 1, true], PLAN, ["~", "~", "0"]);
      expect(yield* rows([bucket([empty])])).toHaveLength(1);
      const foreign = element(["x", 1, 1, true], PLAN, ["8", "8", "1"]);
      expect(
        yield* failure([bucket([element(["y", 2, 2, true], PLAN), foreign])]),
      ).toBe("503 project_check_failed");
      const mixed = element(["x", 1, 1, true], PLAN, [
        String(PROJECT),
        "8",
        "2",
      ]);
      expect(yield* failure([bucket([mixed])])).toBe(
        "503 project_check_failed",
      );
      const unscoped = element(["x", 1, 1, true], PLAN, ["~", "~", "4"]);
      expect(yield* failure([bucket([unscoped])])).toBe(
        "503 project_check_failed",
      );
    }),
  );

  it.effect("refuses a malformed element rather than guess", () =>
    Effect.gen(function* test() {
      const short = element(["x", 1, 1, true], PLAN)
        .split(":")
        .slice(1)
        .join(":");
      expect(yield* failure([bucket([short])])).toBe("503 pack_malformed");
      expect(
        yield* failure([
          { ...bucket([element(["x", 1, 1, true], PLAN)]), c2: 2 },
        ]),
      ).toBe("503 pack_malformed");
      const odd = element(["x", 1, 1, true], PLAN).replace(hex("x"), "7");
      expect(yield* failure([bucket([odd])])).toBe("503 pack_malformed");
    }),
  );

  it.effect.each([
    ["DESC", ["high", "two", "one", "low", "nan", "null"]],
    ["ASC", ["low", "one", "two", "high", "nan", "null"]],
    ["DESC NULLS FIRST", ["null", "nan", "high", "two", "one", "low"]],
    ["ASC NULLS FIRST", ["null", "nan", "low", "one", "two", "high"]],
  ] as const)(
    "sorts infinities, NaN and NULL by rate %s",
    ([direction, expected]) =>
      Effect.gen(function* test() {
        const rates =
          "SELECT event AS who, toFloat(properties.a) / toFloat(properties.b) AS rate FROM events";
        const packed = [
          ["null", "~"],
          ["one", "1.0"],
          ["nan", "NaN"],
          ["low", "-inf"],
          ["two", "2.5"],
          ["high", "inf"],
        ].map(([who = "", rate = ""]) =>
          [hex(who), rate, PROJECT, PROJECT, 1].join(":"),
        );
        for (const query of [
          `${rates} ORDER BY rate ${direction} LIMIT 20000`,
          `SELECT * FROM (${rates} ORDER BY rate ${direction}) LIMIT 20000`,
        ]) {
          const { pack } = compiled(query);
          const found = yield* rows([bucket(packed)], pack);
          expect(found.map(([who]) => who)).toEqual(expected);
          expect(
            found.flatMap(([who, rate]) => (rate === null ? [who] : [])),
          ).toEqual(expected.filter((who) => who !== "one" && who !== "two"));
        }
      }),
  );

  it.effect("answers 422 past each cap", () =>
    Effect.gen(function* test() {
      const one = element(["x", 1, 1, true], PLAN);
      expect(
        yield* failure([{ ...bucket([one]), c2: PACK_CAPS.innerRows + 1 }]),
      ).toBe("422 pack_rows_exceeded");
      const wide = "0".repeat(PACK_CAPS.bucketBytes + 1);
      expect(yield* failure([{ ...bucket([one]), c1: wide }])).toBe(
        "422 pack_bucket_too_large",
      );
      const full = "0".repeat(PACK_CAPS.bucketBytes);
      expect(
        yield* failure(
          Array.from({ length: 11 }, () => ({ ...bucket([one]), c1: full })),
        ),
      ).toBe("422 pack_too_large");
    }),
  );
});

describe("a packed result of plain texts", () => {
  const plan: PackPlan = {
    columns: [{ label: "s", base: "string", ty: ty("string") }],
    order: [{ index: 0, direction: "asc", nulls: "last" }],
    limit: 200_000,
    offset: 0,
    probe: false,
  };

  it.effect("takes 130,000 rows that are the same", () =>
    Effect.gen(function* test() {
      const packed = {
        ...bucket(Array.from({ length: 130_000 }, () => "~:1:1:1")),
        _p0: 1,
        _p1: 1,
      };
      expect((yield* unpack(1, plan, [packed])).length).toBe(130_000);
    }),
  );

  it.effect("keeps a byte order mark at the start of a text", () =>
    Effect.gen(function* test() {
      const texts = ["\u{FEFF}a", "a"];
      const packed = bucket(texts.map((each) => element([each], plan)));
      expect(yield* unpack(PROJECT, plan, [packed])).toEqual([
        ["a"],
        ["\u{FEFF}a"],
      ]);
    }),
  );
});
