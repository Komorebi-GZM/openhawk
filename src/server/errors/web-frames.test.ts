import { runInNewContext } from "node:vm";

import { expect, it } from "@effect/vitest";
import { Predicate, Schema } from "effect";

import { buildIndex, loadIndex } from "./symbol-index.ts";
import { symbolicate } from "./symbolicate.ts";

const Mapped = Schema.Struct({
  $exception_list: Schema.Tuple([
    Schema.Struct({
      stacktrace: Schema.Struct({
        frames: Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]),
      }),
    }),
  ]),
});

const mapped = (script: string, map: object, frame: object) => {
  const index = loadIndex(
    buildIndex({
      minifiedSource: script,
      sourceMap: JSON.stringify({ version: 3, names: [], ...map }),
    }),
  );
  const sent = {
    platform: "web:javascript",
    filename: "https://shop.test/bundle.js",
    chunk_id: "chunk",
    lineno: 1,
    in_app: true,
    ...frame,
  };
  const { $exception_list: list } = Schema.decodeUnknownSync(Mapped)(
    symbolicate(
      { $exception_list: [{ stacktrace: { type: "raw", frames: [sent] } }] },
      () => index,
    ),
  );
  return list[0].stacktrace.frames[0];
};

const positionIn = (script: string) => {
  try {
    runInNewContext(script, {}, { filename: "bundle.js" });
  } catch (error) {
    const at = /bundle\.js:(?<line>\d+):(?<column>\d+)\)/u.exec(
      Predicate.hasProperty(error, "stack") ? String(error.stack) : "",
    );
    return {
      lineno: Number(at?.groups?.["line"]),
      colno: Number(at?.groups?.["column"]),
    };
  }
  throw new Error("the script didn't throw");
};

it.each(["\n", "\r\n", "\r", "\u2028", "\u2029"])(
  "names the function after the line end %j",
  (end) => {
    const script = `function launch(){}${end}function a(){throw new TypeError("boom")}a()`;
    const map = {
      sources: ["pay.ts"],
      names: ["charge"],
      mappings: "AAAA;AACA,SAASA,IAAI",
    };
    expect(mapped(script, map, positionIn(script))).toMatchObject({
      source: "pay.ts",
      line: 2,
      resolved_name: "charge",
    });
  },
);

it("names an async function of Flutter as its source map does", () => {
  for (const name of ["$async$a", "$async$b"]) {
    const map = {
      sources: ["main.dart"],
      names: ["checkout"],
      mappings: "AAAA,qBAAAA",
    };
    const at = (platform: string) =>
      mapped(`function ${name}(){throw 1}`, map, { colno: 22, platform });
    expect(at("web:javascript")).toMatchObject({ resolved_name: "checkout" });
    expect(at("node:javascript")).toMatchObject({ resolved_name: name });
  }
});

const THROWS = ["function main(){\n  throw A.err()}", "AAAA;QACQ"] as const;
const REPEATED = [
  "function main(){throw A.err(\n1)}",
  "AAAA,iBACE;AAAA",
] as const;
const CLOSED = ["function main(){\n}\n\n  throw A.err()", "AAAA;A;;"] as const;

it.each([
  ["before the first mapping of its line", THROWS, [2, 3], [1, 1]],
  ["on a mapping of its line", THROWS, [2, 9], [2, 9]],
  ["before a repeated position", REPEATED, [2, 1], [2, 3]],
  [
    "after two mapped lines",
    ["function main(){\n  x();\n\n  throw A.err()}", "AAAA;EACA;;QAAQ"],
    [4, 3],
    [2, 1],
  ],
  [
    "five lines later",
    ["function main(){\n\n\n\n\n  throw A.err()}", "AAAA;;;;;QACQ"],
    [6, 3],
    [1, 1],
  ],
  [
    "six lines later",
    ["function main(){\n\n\n\n\n\n  throw A.err()}", "AAAA;;;;;;QACQ"],
    [7, 3],
    undefined,
  ],
  ["after an unmapped part", CLOSED, [4, 3], undefined],
  ["in an unmapped part", CLOSED, [2, 1], undefined],
  [
    "after another function",
    ["function a(){x()}\nfunction b(){\n  throw y(); z()}", "aAAA;;aACQ"],
    [3, 3],
    undefined,
  ],
] as const)(
  "places a frame of Flutter Web %s",
  (_where, [script, mappings], [lineno, colno], expected) => {
    const frame = mapped(
      script,
      { sources: ["main.dart"], mappings, x_org_dartlang_dart2js: {} },
      { lineno, colno },
    );
    expect(
      frame["resolved"] === true ? [frame["line"], frame["column"]] : undefined,
    ).toEqual(expected);
  },
);

it("looks for a mapping on earlier lines only for Flutter Web", () => {
  const [script, mappings] = THROWS;
  const map = { sources: ["main.dart"], mappings };
  const dart = { ...map, x_org_dartlang_dart2js: {} };
  const frame = { lineno: 2, colno: 3 };
  const inNode = { ...frame, platform: "node:javascript" };
  expect(mapped(script, map, frame)).toMatchObject({ resolved: false });
  expect(mapped(script, dart, inNode)).toMatchObject({ resolved: false });
});

it("takes column 0 for the first column", () => {
  const map = {
    sources: ["vendor.js", "app.js"],
    mappings: "AAAA,UCAA",
    ignoreList: [0],
  };
  const script = "function vendor(){} function app(){}";
  for (const platform of ["web:javascript", "node:javascript"]) {
    for (const colno of [0, 1]) {
      expect(mapped(script, map, { colno, platform })).toMatchObject({
        source: "vendor.js",
        in_app: false,
      });
    }
  }
});

it.each([
  ["node:javascript", "node:fs", false],
  ["node:javascript", "webpack:///app/src/user.ts", true],
  ["web:javascript", "webpack:///app/node_modules/react/index.js", false],
  [
    "web:javascript",
    "webpack:///app/../dependencies/compose/ui/src/commonMain/kotlin/androidx/compose/ui/Button.kt",
    false,
  ],
  [
    "web:javascript",
    "webpack:///app/../dependencies/compose/resources/src/commonMain/kotlin/org/jetbrains/compose/resources/Resource.kt",
    false,
  ],
  [
    "web:javascript",
    "webpack:///app/src/commonMain/kotlin/com/example/checkout/App.kt",
    true,
  ],
])(
  "says if a mapped %s frame is the app's own: %s",
  (platform, source, own) => {
    const map = { sources: [source], mappings: "AAAA" };
    expect(
      mapped("function a(){throw 1}", map, { colno: 15, platform }),
    ).toMatchObject({ resolved: true, in_app: own });
  },
);
