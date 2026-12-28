import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { bucketSymbolStore, symbolSetKey } from "../storage/symbol-store.ts";
import { makeSymbolCaches } from "../storage/symbolicator.ts";
import { capturedErrors } from "../testing/captured-errors.ts";
import { onEachDatabase, portableSql } from "../testing/databases.ts";
import { memoryBucket } from "../testing/memory-bucket.ts";
import { symbolSet } from "../testing/test-bundle.ts";
import { issueEventFields } from "./issue-event-fields.ts";

const by = (library: string, version: string) => ({
  $lib: library,
  $lib_version: version,
});

const go = (name: string, extra: object = { in_app: true }) => ({
  platform: "go",
  function: name,
  filename: `${name}.go`,
  lineno: 1,
  ...extra,
});

const goError = (version: string, ...frames: readonly object[]) => ({
  ...by("posthog-go", version),
  $exception_list: [
    { type: "Error", value: "boom", stacktrace: { type: "raw", frames } },
  ],
});

onEachDatabase("An error that an SDK sent the other way around", (it) => {
  it.effect("has the title and severity of the error that was thrown", () =>
    Effect.gen(function* () {
      const { capture, search } = yield* capturedErrors();
      const cause = {
        type: "KeyError",
        value: "card",
        mechanism: { handled: true },
      };
      const thrown = {
        type: "CheckoutError",
        value: "pay failed",
        mechanism: { handled: false },
      };
      yield* capture({
        ...by("posthog-python", "7.30.0"),
        $exception_level: "error",
        $exception_list: [cause, thrown],
      });
      yield* capture({
        ...by("posthog-python", "7.31.0"),
        $exception_level: "error",
        $exception_list: [thrown, cause],
      });
      expect(yield* search()).toMatchObject([
        {
          name: "CheckoutError",
          description: "pay failed",
          severity: "high",
          aggregations: { occurrences: 2 },
        },
      ]);
    }),
  );

  it.effect("points to the function that failed", () =>
    Effect.gen(function* () {
      const { capture, search, detail } = yield* capturedErrors();
      yield* capture(goError("1.20.0", go("main"), go("pay")));
      yield* capture(goError("1.19.0", go("pay"), go("main")));
      const issues = yield* search();
      expect(issues).toMatchObject([{ aggregations: { occurrences: 2 } }]);
      expect(yield* detail(issues[0]?.id ?? "")).toMatchObject({
        function: "pay",
        source: "pay.go",
        top_in_app_frame: { function: "pay", source: "pay.go" },
      });
    }),
  );

  it.effect("is in the same issue when a prerelease sent it", () =>
    Effect.gen(function* () {
      const { capture, search } = yield* capturedErrors();
      const released = [go("main"), go("pay")];
      yield* capture(goError("1.20.0", ...released));
      yield* capture(goError("1.20.0+build.5", ...released));
      yield* capture(goError("1.21.0-rc.1", ...released));
      yield* capture(goError("1.20.0-rc.1", ...released.toReversed()));
      expect(yield* search()).toMatchObject([
        { aggregations: { occurrences: 4 } },
      ]);
    }),
  );
});

onEachDatabase("A stack frame without in_app", (it) => {
  it.effect("counts as the app's own, as in PostHog", () =>
    Effect.gen(function* () {
      const { capture, search, detail } = yield* capturedErrors();
      const error = goError(
        "1.20.0",
        go("main"),
        go("pay", {}),
        go("lib", { in_app: false }),
      );
      yield* capture(error);
      expect(yield* detail((yield* search())[0]?.id ?? "")).toMatchObject({
        function: "pay",
        top_in_app_frame: { function: "pay", source: "pay.go" },
      });
      const event = {
        uuid: "",
        timestamp: "",
        distinct_id: "ann",
        properties: error,
      };
      expect(
        issueEventFields([event], {
          include: ["stacktrace"],
          onlyAppFrames: true,
        }),
      ).toMatchObject([
        {
          properties: {
            $exception_list: [
              {
                stacktrace: {
                  frames: [{ function: "main" }, { function: "pay" }],
                },
              },
            ],
          },
        },
      ]);
    }),
  );
});

const section = (column: number, source: string, mappings: string) => ({
  offset: { line: 0, column },
  map: { version: 3, sources: [source], names: [], mappings },
});

onEachDatabase("A source map with sections", (it) => {
  it.effect("doesn't name the file of the section before", () =>
    Effect.gen(function* () {
      const bucket = memoryBucket();
      const { capture, search, detail } = yield* capturedErrors({
        store: bucketSymbolStore(bucket),
        caches: makeSymbolCaches(),
      });
      const id = "0193f6d2-7c1e-7000-8000-000000000001";
      const key = symbolSetKey(1, id);
      const map = {
        version: 3,
        sections: [section(0, "a.ts", "AAAA"), section(4, "b.ts", "KAAA")],
      };
      yield* bucket.put(key, symbolSet("a();b(); c();", JSON.stringify(map)));
      yield* portableSql(
        `insert into error_tracking_symbol_sets (id, project_id, ref, storage_key, content_hash) values ('${id}', 1, 'shop', '${key}', 'abc1')`,
      );
      const sourceAt = (colno: number) =>
        Effect.gen(function* () {
          const type = `Error${colno}`;
          const frame = {
            platform: "web:javascript",
            filename: "https://shop.test/shop.js",
            function: "x",
            chunk_id: "shop",
            lineno: 1,
            colno,
          };
          yield* capture({
            $exception_list: [
              { type, stacktrace: { type: "raw", frames: [frame] } },
            ],
          });
          const issue = (yield* search()).find(({ name }) => name === type);
          return yield* detail(issue?.id ?? "");
        });
      expect(yield* sourceAt(1)).toMatchObject({ source: "a.ts" });
      expect(yield* sourceAt(5)).toMatchObject({ source: "/shop.js" });
      expect(yield* sourceAt(10)).toMatchObject({ source: "b.ts" });
    }),
  );
});

onEachDatabase("A search of issues", (it) => {
  it.effect("finds an issue whose own fingerprint is empty", () =>
    Effect.gen(function* () {
      const { capture, search } = yield* capturedErrors();
      yield* capture(
        ...["", "card"].map((fingerprint) => ({
          $exception_list: [{ type: "Error", value: "boom" }],
          $exception_fingerprint: fingerprint,
          $issue_name: "Card declined",
        })),
      );
      const issues = yield* search({ searchQuery: "declined" });
      expect(issues).toHaveLength(2);
      for (const { id } of issues) {
        expect(yield* search({ searchQuery: id })).toMatchObject([{ id }]);
      }
    }),
  );

  it.effect("takes a Windows path as it is shown", () =>
    Effect.gen(function* () {
      const { capture, search } = yield* capturedErrors();
      const filename = String.raw`C:\shop\pay.go`;
      yield* capture(goError("1.20.0", go("pay", { filename })));
      expect(yield* search({ filePath: filename })).toMatchObject([
        { source: filename },
      ]);
      expect(yield* search({ filePath: String.raw`C:\shop\cart.go` })).toEqual(
        [],
      );
    }),
  );

  it.effect("refuses a firstSeenAfter that isn't a date, as PostHog does", () =>
    Effect.gen(function* () {
      const { ask, capture, search } = yield* capturedErrors();
      yield* capture(goError("1.20.0", go("pay")));
      for (const firstSeenAfter of ["-24h", "-5M", "2026-12-01T10:00:00Z"]) {
        expect(yield* search({ firstSeenAfter })).toHaveLength(1);
      }
      for (const firstSeenAfter of ["yesterday", "-24H", "-100000y", ""]) {
        expect(
          yield* ask("error_tracking/query/issues/", { firstSeenAfter }),
        ).toMatchObject({ status: 400, body: { attr: "firstSeenAfter" } });
      }
    }),
  );
});
