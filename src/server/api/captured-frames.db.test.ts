import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { capturedErrors } from "../testing/captured-errors.ts";
import { onEachDatabase } from "../testing/databases.ts";

const python = (stacktrace: object) => ({
  $lib: "posthog-python",
  $lib_version: "3.7.0",
  $exception_list: [{ type: "ConnectionError", value: "refused", stacktrace }],
});

const processed = (source: string, name: string, extra = {}) => ({
  $exception_list: [
    {
      type: "ReferenceError",
      value: "issue is not defined",
      stacktrace: {
        type: "resolved",
        frames: [
          {
            raw_id: `${source}${name}`,
            mangled_name: name,
            source,
            line: 26_141,
            column: 33,
            in_app: true,
            lang: "javascript",
            resolved: false,
            ...extra,
          },
        ],
      },
    },
  ],
});

onEachDatabase("An error of an old Python SDK", (it) => {
  it.effect("is in the same issue with or without its tags", () =>
    Effect.gen(function* () {
      const { capture, search } = yield* capturedErrors();
      const frame = {
        filename: "example/service.py",
        function: "start",
        lineno: 12,
        context_line: "    connect()",
        pre_context: [],
        post_context: [],
        in_app: true,
      };
      const tagged = { ...frame, platform: "python" };
      const located = {
        abs_path: "/app/example/service.py",
        module: "example.service",
      };
      yield* capture(
        python({ frames: [frame] }),
        python({ type: "raw", frames: [frame] }),
        python({ type: "raw", frames: [tagged] }),
      );
      yield* capture(
        python({ frames: [{ ...frame, ...located }] }),
        python({ type: "raw", frames: [{ ...frame, ...located }] }),
        python({ type: "raw", frames: [{ ...tagged, ...located }] }),
      );
      const found = {
        source: "example/service.py",
        aggregations: { occurrences: 3 },
      };
      expect(yield* search()).toMatchObject([found, found]);
    }),
  );
});

onEachDatabase("An error that PostHog processed", (it) => {
  it.effect("is grouped by its files and functions", () =>
    Effect.gen(function* () {
      const { capture, search } = yield* capturedErrors();
      yield* capture(
        processed("/chunk.js", "load"),
        processed("/chunk.js", "load", { line: 7 }),
        processed("/admin.js", "load"),
        processed("/chunk.js", "save"),
        processed("/chunk.js", "load", { lang: "python" }),
        processed("/chunk.js", "x", {
          resolved: true,
          resolved_name: "load",
        }),
      );
      const issues = yield* search({ orderBy: "occurrences" });
      expect(issues).toHaveLength(5);
      expect(issues[0]).toMatchObject({
        source: "/chunk.js",
        aggregations: { occurrences: 2 },
      });
    }),
  );
});

const frames = (type: string, ...list: readonly object[]) => ({
  $exception_list: [
    { type, value: "boom", stacktrace: { type: "raw", frames: list } },
  ],
});

onEachDatabase(
  "A frame of a library that its SDK sent as the app's own",
  (it) => {
    it.effect.each([
      [
        {
          platform: "python",
          filename: "app.py",
          function: "login",
          module: "app",
        },
        {
          platform: "python",
          filename: "redis/connection.py",
          abs_path:
            "/usr/local/lib/python3.11/site-packages/redis/connection.py",
          function: "connect",
          module: "redis.connection",
        },
      ],
      [
        {
          platform: "python",
          filename: "json/api.py",
          abs_path: "/app/json/api.py",
          function: "show",
          module: "json.api",
        },
        {
          platform: "python",
          filename: "functools.py",
          function: "__get__",
          module: "functools",
        },
      ],
      [
        { platform: "python", filename: "app.py", function: "login" },
        {
          platform: "python",
          filename: "<frozen importlib._bootstrap>",
          abs_path: "/app/<frozen importlib._bootstrap>",
          function: "_find_and_load",
          module: "importlib._bootstrap",
        },
      ],
      [
        {
          platform: "node:javascript",
          filename: "/app/src/user.js",
          function: "getUser",
        },
        {
          platform: "node:javascript",
          filename: "/app/node_modules/express/index.js",
          function: "handle",
        },
      ],
      [
        {
          platform: "node:javascript",
          filename: "/app/src/user.js",
          function: "getUser",
        },
        {
          platform: "node:javascript",
          filename: "node:internal/process/task_queues",
          function: "run",
        },
      ],
      [
        {
          platform: "web:javascript",
          filename: "https://shop.test/shop.js",
          function: "a.onmessage",
          lineno: 290,
          colno: 9,
        },
        {
          platform: "web:javascript",
          filename: "<anonymous>",
          function: "JSON.parse",
        },
      ],
    ] as const)("isn't where the app failed: %o", ([own, library]) =>
      Effect.gen(function* () {
        const { capture, search, detail, ask } = yield* capturedErrors();
        yield* capture(
          frames(
            "Error",
            { ...own, in_app: true },
            { ...library, in_app: true },
          ),
        );
        const issue = (yield* search())[0];
        expect(yield* detail(issue?.id ?? "")).toMatchObject({
          function: own.function,
          top_in_app_frame: { function: own.function },
        });
        const { body } = yield* ask("query/", {
          query: {
            kind: "HogQLQuery",
            query: "select properties.$exception_list from events",
          },
        });
        expect(JSON.stringify(body).replaceAll("\\", "")).toContain(
          '"in_app":false',
        );
      }),
    );
  },
);

onEachDatabase("A Dart frame", (it) => {
  it.effect("is found by the path that is shown", () =>
    Effect.gen(function* () {
      const { capture, search, detail } = yield* capturedErrors();
      const source = "package:sample/main.dart";
      const sent = { platform: "dart", abs_path: source, function: "main" };
      yield* capture(
        frames("Plain", sent),
        frames("Named", { ...sent, filename: "main.dart" }),
      );
      const issues = yield* search({ filePath: source });
      expect(issues).toMatchObject([{ source }, { source }]);
      for (const { id } of issues) {
        expect(yield* detail(id)).toMatchObject({
          source,
          top_in_app_frame: { source },
        });
      }
    }),
  );
});

onEachDatabase("A custom frame", (it) => {
  it.effect("keeps its file when it was sent as resolved", () =>
    Effect.gen(function* () {
      const { capture, search } = yield* capturedErrors();
      yield* capture(
        frames("Error", {
          platform: "custom",
          lang: "elixir",
          filename: "cart.ex",
          function: "charge",
          resolved: true,
        }),
      );
      expect(yield* search()).toMatchObject([{ source: "cart.ex" }]);
    }),
  );
});
