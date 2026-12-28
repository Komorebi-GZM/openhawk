import { describe, expect, it } from "@effect/vitest";

import { buildIndex, loadIndex, resolvePosition } from "./symbol-index.ts";

type Entry = readonly [column: number, name?: string, original?: number];

const NO_ENTRIES: readonly Entry[] = [];

const columnsOf = (script: string): number[] =>
  [...script.matchAll(/\$/gu)].map((match) => match.index);

const namesIn = (
  script: string,
  entries = NO_ENTRIES,
): (string | undefined)[] => {
  const marks = columnsOf(script);
  const names = [...new Set(entries.flatMap(([, name]) => name ?? []))];
  const segments = [...marks.map((column): Entry => [column]), ...entries].map(
    ([column, name, original = column]) =>
      name === undefined
        ? [column, 0, 0, original]
        : [column, 0, 0, original, names.indexOf(name)],
  );
  const index = loadIndex(
    buildIndex({
      minifiedSource: `${script}\n`,
      sourceMap: JSON.stringify({
        version: 3,
        sources: ["a.ts"],
        names,
        mappings: [
          segments.toSorted(([left = 0], [right = 0]) => left - right),
        ],
      }),
    }),
  );
  return marks.map((column) => resolvePosition(index, 1, column + 1)?.name);
};

describe("the name of a function in a minified script", () => {
  it.each([
    ["$;foo(()=>{$})", [undefined, undefined]],
    ["function pay(a=()=>{$}){$;()=>{$}}", [undefined, "pay", undefined]],
    ["const pay=()=>{$},{a=()=>{$}}=()=>{$}", ["pay", undefined, undefined]],
    ["const pay=foo(c?[()=>{$}]:(0,()=>{$}))", ["pay", "pay"]],
    ["const pay=function go(){$}", ["go"]],
    [
      "shop.pay=function go(){$};shop[key]=function go(){$}",
      ["shop.go", "shop[keygo"],
    ],
    ["shop.cart.pay=()=>{$};this.pay??=()=>{$}", ["shop.cart.pay", "this.pay"]],
    [
      "f().a=()=>{$};[a]=()=>{$};(a).b=()=>{$};a=b.c=()=>{$}",
      [undefined, undefined, undefined, "b.c"],
    ],
    ["const x=[f().a=()=>{$}]", ["x"]],
    ["class A{#p;m(){this.#p=()=>{$};a.#p.b=()=>{$}}}", ["this", "a.b"]],
  ])("follows variables and assignments: %s", (script, names) => {
    expect(namesIn(script)).toEqual(names);
  });

  it.each([
    ["key", "shop[key]"],
    ['"pay"', 'shop["pay"]'],
    [String.raw`'a"\n'`, 'shop["a"\n"]'],
    ["0x10", "shop[16]"],
    ["1e21", "shop[1000000000000000000000]"],
    ["0x10n", "shop[16n]"],
    ["/a/g", "shop[/a/g]"],
    ["null", "shop[null]"],
    ["a.b", "shop[<computed>]"],
    ["(key)", "shop[<computed>]"],
  ])("writes shop[%s] as %s", (key, name) => {
    expect(namesIn(`shop[${key}]=()=>{$}`)).toEqual([name]);
  });

  it.each([
    ['{a:()=>{$},"b":()=>{$},[c]:()=>{$}}', ["pay.a", "pay", "pay"]],
    [
      '{a(){$},"b c"(){$},7(){$},[c](){$}}',
      ["pay.a", 'pay.<"b c">', "pay.<7>", "pay.<computed>"],
    ],
    ["{a:{b:[()=>{$}]},c:function go(){$}}", ["pay.a.b", "pay.go"]],
    [
      "{get a(){$;()=>{$};({b:()=>{$}})},set 'c'(v=()=>{$}){$}}",
      ["get pay.a", "pay", "pay.b", "pay", 'set pay.<"c">'],
    ],
  ])("adds the keys of an object: %s", (object, names) => {
    expect(namesIn(`const pay=${object}`)).toEqual(names);
  });

  it("leaves out the dot right behind an assignment to a property", () => {
    expect(
      namesIn(
        "shop.cart={pay:()=>{$},a:{b(){$}},get c(){$}};cart={pay(){$}};shop.cart=class A{m(){$}}",
      ),
    ).toEqual([
      "shop.cartpay",
      "shop.carta.b",
      "get shop.cart.c",
      "cart.pay",
      "shop.cartA.m",
    ]);
  });

  it("puts <object> in front when nothing outside the object has a name", () => {
    expect(
      namesIn(
        "foo({a:()=>{$},'b':()=>{$},c:{d(){$},get e(){$}},get f(){$}},class A{x={y:()=>{$}}});class B{x={y:()=>{$}}}",
      ),
    ).toEqual([
      "<object>.a",
      undefined,
      "<object>.c.d",
      "get <object>.c.e",
      "get f",
      "<object>.A.y",
      "B.y",
    ]);
  });
});

describe("the name of a class and its members", () => {
  it.each([
    ["class A{x=$;static{$}}", ["new A", "new A"]],
    ["const a=class{x=$},b=class B{x=$}", ["new a", "new b.B"]],
    ["foo(class{x=$;m(){$}get g(){$}})", [undefined, "m", "get g"]],
    [
      "class A{constructor(){$;()=>{$}}static constructor(){$}}",
      ["new A", undefined, "new A"],
    ],
    [
      "class A{m(){$}async*[k](){$}'a b'(){$}#p(){$}}",
      ["A.m", "A.<computed>", 'A.<"a b">', "A.#p"],
    ],
    [
      "class A{get g(){$}static set 7(v){$}get #p(){$}}",
      ["get A.g", "set A.<7>", "A.#p"],
    ],
    ["class A extends f(()=>{$}){x=()=>{$};static{()=>{$}}}", ["A", "A", "A"]],
  ])("%s", (script, names) => {
    expect(namesIn(script)).toEqual(names);
  });

  it("begins a method where its member begins", () => {
    expect(
      namesIn("class A{static async[$](){}get[$](){}}({[$](){},get[$](){}})"),
    ).toEqual([
      "A.<computed>",
      "get A.<computed>",
      "<object>.<computed>",
      "get <computed>",
    ]);
  });
});

describe("original names", () => {
  const script = "const pay=()=>{$};";

  it.each<[string, readonly Entry[], string]>([
    [
      "at the word",
      [
        [6, "a"],
        [9, "b"],
      ],
      "a",
    ],
    ["one column before it", [[5, "a"]], "a"],
    ["two columns before it", [[4, "a"]], "pay"],
    ["right behind it", [[6], [9, "b"]], "b"],
    ["past the end", [[6], [10, "b"]], "pay"],
    ["at the neighbour, from the same place", [[0, "a", 6], [6]], "a"],
    ["at the neighbour, from another place", [[0, "a"], [6]], "pay"],
    ["at the last character", [[6], [16, "b"], [17]], "b"],
    [
      "at the last character of a renamed one",
      [[6, "a"], [16, "b"], [17]],
      "a",
    ],
  ])("takes the name %s", (_where, entries, name) => {
    expect(namesIn(script, entries)).toEqual([name]);
  });

  it("replaces every word, but nothing else", () => {
    const words = "this.a.b=()=>{$};c[d]={e:()=>{$}};class f{#g(){$}'h'(){$}}";
    const entries = [...words.matchAll(/this|#?\b[a-h]\b/gu)].map(
      ({ 0: word, index }): Entry => [index, word.toUpperCase()],
    );
    expect(namesIn(words, entries)).toEqual([
      "this.A.B",
      "C[D]E",
      "F.##G",
      'F.<"h">',
    ]);
  });

  it("names a function without a name after its last character", () => {
    expect(namesIn("foo(()=>{$})", [[10, "a"], [11]])).toEqual(["a"]);
  });
});

it(
  "names 100,000 functions and deep nesting in time",
  { timeout: 20_000 },
  () => {
    const flat = "a.b=()=>{};".repeat(100_000);
    expect(namesIn(`${flat}a.b=()=>{$}`)).toEqual(["a.b"]);
    const depth = 250;
    const nested = `x=${"{a:()=>{},b:".repeat(depth)}()=>{$}${"}".repeat(depth)}`;
    expect(namesIn(nested)).toEqual([`x${".b".repeat(depth)}`]);
  },
);

it("cuts a function's name at 1,000 characters, in the script and in the map", () => {
  const long = "a".repeat(5000);
  const script = `const ${long}={pay(){$}};const b={go(){$}}`;
  expect(
    namesIn(script, [[script.lastIndexOf("b="), "c".repeat(5000)]]),
  ).toEqual(["a".repeat(1000), "c".repeat(1000)]);
});
