import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Ref,
  Schema,
  Stream,
} from "effect";
import { expect, test } from "effect-playwright/test";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { TestBundle } from "../src/server/testing/test-bundle.ts";
import {
  buildTestBundle,
  CHECKOUT_SOURCE,
} from "../src/server/testing/test-bundle.ts";
import { portableSql } from "./database.ts";
import { issueEvents } from "./issue-events.ts";
import {
  apiJson,
  E2EProject,
  e2eProject,
  OPENHAWK_URL,
  newPage,
  poll,
  posthogJs,
  rows,
} from "./openhawk.ts";

const SHOP = "http://shop.localhost:4173";

const shopPage = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <script src="/posthog.js"></script>
    <script>
      const params = new URLSearchParams(location.search);
      posthog.init(params.get("token"), {
        api_host: params.get("host"),
        opt_out_useragent_filter: true,
        autocapture: false,
        capture_pageview: false,
      });
    </script>
    <script src="/assets/checkout.js"></script>
  </head>
  <body>
    <button id="check-out">Check out</button>
    <script>
      document.querySelector("#check-out").addEventListener("click", () => {
        try {
          shop.checkout({ items: [{ price: -1 }] });
        } catch (error) {
          posthog.captureException(error);
        }
      });
    </script>
  </body>
</html>`;

const run = Effect.fn("run")(function* run(
  label: string,
  command: ChildProcess.Command,
) {
  const handle = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
    command,
  );
  const output = yield* handle.all.pipe(Stream.decodeText(), Stream.mkString);
  if ((yield* handle.exitCode) !== ChildProcessSpawner.ExitCode(0)) {
    return yield* Effect.die(new Error(`${label} failed:\n${output}`));
  }
  return output;
}, Effect.scoped);

const git = (cwd: string, args: readonly string[]) =>
  run(`git ${args.join(" ")}`, ChildProcess.make("git", args, { cwd }));

const commitShop = (root: string) =>
  Effect.gen(function* commit() {
    yield* git(root, ["init", "--quiet", "--initial-branch=main"]);
    yield* git(root, [
      "remote",
      "add",
      "origin",
      "https://github.com/example/shop.git",
    ]);
    yield* git(root, ["add", "src"]);
    yield* git(root, [
      "-c",
      "user.name=e2e",
      "-c",
      "user.email=e2e@example.test",
      "commit",
      "--quiet",
      "-m",
      "shop",
    ]);
  });

class Shop extends Context.Service<
  Shop,
  {
    readonly root: string;
    readonly bundle: TestBundle;
    readonly injected: Ref.Ref<string>;
  }
>()("openhawk/tests/Shop") {}

const shop = Layer.effect(
  Shop,
  Effect.gen(function* makeShop() {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "openhawk-shop-" }),
    );
    const bundle = yield* buildTestBundle(root, CHECKOUT_SOURCE);
    yield* commitShop(root);
    return { root, bundle, injected: yield* Ref.make("") };
  }),
);

const hog = Effect.fn("hog")(function* hog(args: readonly string[]) {
  const { root } = yield* Shop;
  const project = yield* E2EProject;
  const path = yield* Path.Path;
  const bin = yield* path.fromFileUrl(
    new URL("../node_modules/.bin/hog", import.meta.url),
  );
  return yield* run(
    `hog ${args.join(" ")}`,
    ChildProcess.make(bin, args, {
      cwd: root,
      env: {
        PATH: yield* Config.String("PATH").pipe(Config.withDefault("")),
        HOME: root,
        HOG_HOST: OPENHAWK_URL,
        HOG_PROJECT_ID: String(project.id),
        HOG_PERSONAL_API_KEY: project.apiKey,
        HTTPS_PROXY: "http://127.0.0.1:9",
        HTTP_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "localhost,127.0.0.1,openhawk.localhost",
      },
    }),
  );
});

const Results = Schema.Struct({ results: Schema.Array(Schema.Unknown) });

const results = (path: string) =>
  Effect.map(apiJson(path, Results), (body) => body.results);

const readFile = (dir: string, name: string) =>
  Effect.gen(function* read() {
    const path = yield* Path.Path;
    return yield* (yield* FileSystem.FileSystem).readFileString(
      path.join(dir, name),
    );
  });

const symbolSets = Effect.gen(function* symbolSets() {
  const project = yield* E2EProject;
  return yield* rows(
    Schema.Struct({ ref: Schema.String, hash: Schema.NullOr(Schema.String) }),
    portableSql(`
      select ref, content_hash as hash from error_tracking_symbol_sets
      where project_id = ${project.id}
    `),
  );
});

// https://github.com/Jobflow-io/effect-playwright/blob/37cd83a9f519e324ed7e76c4978a11303fa1e1f9/src/test.ts#L355-L360
test.describe(() => {
  test.layer(e2eProject("symbolication e2e"))((it) => {
    it.describe.configure({ mode: "serial" });

    it.layer(shop)("source maps uploaded with the real hog CLI", (cli) => {
      cli.effect(
        "inject creates a release and stamps a chunk id into the bundle",
        () =>
          Effect.gen(function* inject() {
            const { bundle, injected } = yield* Shop;
            yield* hog(["error-tracking", "inject", bundle.dir]);
            const script = yield* readFile(bundle.dir, "checkout.js");
            yield* Ref.set(injected, script);
            expect(script).toContain("_posthogChunkIds");
            expect(yield* results("/error_tracking/releases")).toEqual([
              expect.objectContaining({
                project: "shop",
                version: expect.any(String),
              }),
            ]);
          }),
      );

      cli.effect(
        "upload sends the symbol set to OpenHawk, which stores it in R2",
        () =>
          Effect.gen(function* upload() {
            const { bundle, injected } = yield* Shop;
            const output = yield* hog([
              "error-tracking",
              "upload",
              bundle.dir,
              "--kind",
              "js",
              "--delete-after",
            ]);
            expect(output).toContain('"status":"uploaded"');
            const path = yield* Path.Path;
            expect(
              yield* (yield* FileSystem.FileSystem).exists(
                path.join(bundle.dir, "checkout.js.map"),
              ),
            ).toBe(false);
            const sets = yield* symbolSets;
            expect(sets).toEqual([
              { ref: expect.any(String), hash: expect.any(String) },
            ]);
            expect(yield* Ref.get(injected)).toContain(
              sets[0]?.ref ?? "missing",
            );
          }),
      );

      cli.effect(
        "rebuilding the same code finds its release and uploads nothing new",
        () =>
          Effect.gen(function* rebuild() {
            const { root } = yield* Shop;
            const rebuilt = yield* buildTestBundle(root, CHECKOUT_SOURCE);
            yield* hog(["error-tracking", "inject", rebuilt.dir]);
            const output = yield* hog([
              "error-tracking",
              "upload",
              rebuilt.dir,
              "--kind",
              "js",
              "--delete-after",
            ]);
            expect(output).toContain('"status":"already_present"');
            const sets = yield* symbolSets;
            expect(sets).toHaveLength(1);
            expect(yield* readFile(rebuilt.dir, "checkout.js")).toContain(
              sets[0]?.ref ?? "missing",
            );
            expect(yield* results("/error_tracking/releases")).toHaveLength(1);
          }),
      );

      cli.effect(
        "an exception from the minified bundle comes back with its original frames",
        () =>
          Effect.gen(function* symbolicate() {
            const project = yield* E2EProject;
            const injected = yield* Ref.get((yield* Shop).injected);
            const script = yield* posthogJs("array.full.js");
            const page = yield* newPage;
            yield* page.use((native) =>
              native.route(`${SHOP}/**`, async (route) => {
                const { pathname } = new URL(route.request().url());
                if (pathname === "/posthog.js") {
                  await route.fulfill({
                    body: script,
                    contentType: "text/javascript",
                  });
                } else if (pathname === "/assets/checkout.js") {
                  await route.fulfill({
                    body: injected,
                    contentType: "text/javascript",
                  });
                } else {
                  await route.fulfill({
                    body: shopPage,
                    contentType: "text/html",
                  });
                }
              }),
            );
            const params = new URLSearchParams({
              token: project.token,
              host: OPENHAWK_URL,
            });
            yield* page.goto(`${SHOP}/?${params.toString()}`);
            yield* poll(page.evaluate("typeof shop.checkout"), (type) => {
              expect(type).toBe("function");
            });
            yield* page.locator("#check-out").click();

            yield* poll(results("/error_tracking/issues"), (issues) => {
              expect(issues).toEqual([
                expect.objectContaining({ name: "RangeError" }),
              ]);
            });
            const [issue] = yield* results("/error_tracking/issues");
            const { id } = yield* Schema.decodeUnknownEffect(
              Schema.Struct({ id: Schema.String }),
            )(issue);
            const [event] = yield* issueEvents(id);
            expect(event).toMatchObject({
              event: "$exception",
              properties: {
                $exception_functions: expect.arrayContaining([
                  "priceWithTax",
                  "totalOf",
                ]),
                $exception_list: [
                  {
                    type: "RangeError",
                    stacktrace: {
                      frames: expect.arrayContaining([
                        expect.objectContaining({
                          resolved: true,
                          source: "../src/checkout.ts",
                          line: 15,
                          column: 15,
                          resolved_name: "priceWithTax",
                          chunk_id: expect.any(String),
                        }),
                        expect.objectContaining({
                          resolved: true,
                          line: 8,
                          resolved_name: "totalOf",
                        }),
                        expect.objectContaining({
                          resolved: true,
                          line: 22,
                          resolved_name: "Register.ring",
                        }),
                      ]),
                    },
                  },
                ],
              },
            });
            yield* page.goto(
              `${OPENHAWK_URL}/project/${String(project.id)}/errors/${id}`,
            );
            yield* page
              .getByText("src/checkout.ts:15:15")
              .first()
              .waitFor({ state: "visible" });
          }),
      );
    });
  });
});
