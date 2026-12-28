import { Effect, FileSystem, Path } from "effect";
import { expect, test } from "effect-playwright/test";
import { HttpClient } from "effect/http";
import installed from "posthog-js/package.json" with { type: "json" };

import {
  e2eProject,
  OPENHAWK_URL,
  literal,
  newPage,
  poll,
  posthogJs,
} from "./openhawk.ts";
import {
  eventCount,
  inPage,
  openShop,
  recorderStarted,
  recordingStatus,
  staticUrl,
} from "./shop.ts";

const { version } = installed;
const VERSIONED = `/static/${version}/`;
const LEGACY = new RegExp(String.raw`^/static/[\w.-]+\?v=${version}$`, "u");

const LICENSE =
  '</static/LICENSE.txt>; rel="license", </static/THIRD_PARTY_NOTICES.md>; rel="license"';

interface Script {
  readonly status: string;
  readonly url: string;
  readonly license?: string | undefined;
}

const served = ({ status, license }: Script) =>
  status === "200" && license === LICENSE;

const installedRecorder = Effect.gen(function* read() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return new Uint8Array(
    yield* fs.readFile(
      yield* path.fromFileUrl(
        new URL("../node_modules/posthog-js/dist/recorder.js", import.meta.url),
      ),
    ),
  );
});

const fetched = (path: string) =>
  Effect.gen(function* get() {
    const response = yield* HttpClient.get(`${OPENHAWK_URL}${path}`);
    return {
      status: response.status,
      cacheControl: response.headers["cache-control"],
      bytes: new Uint8Array(yield* response.arrayBuffer),
    };
  });

const strictByDefault = Effect.map(posthogJs("array.js"), (bundle) =>
  bundle.includes("strict_script_versioning"),
);

const ofInstalledVersion = (url: string) =>
  url.startsWith(VERSIONED) || LEGACY.test(url);

const loadLazyScripts = (
  options: Readonly<Record<string, string>>,
  failVersioned: boolean,
) =>
  Effect.gen(function* run() {
    const page = yield* newPage;
    const scripts: Script[] = [];
    yield* page.use(async (native) => {
      native.on("response", (response) => {
        const url = staticUrl(response.url());
        if (url !== undefined) {
          scripts.push({
            status: String(response.status()),
            url,
            license: response.headers()["link"],
          });
        }
      });
      native.on("requestfailed", (request) => {
        const url = staticUrl(request.url());
        if (url !== undefined) {
          scripts.push({ status: "failed", url });
        }
      });
      if (failVersioned) {
        await native.route(`${OPENHAWK_URL}${VERSIONED}**`, (route) =>
          route.fulfill({ status: 503, body: "" }),
        );
      }
    });
    yield* openShop(page, "/", "array.js", options);
    yield* poll(
      Effect.sync(() => scripts),
      (answered) => {
        expect(answered).toContainEqual(
          expect.objectContaining({
            status: "200",
            url: expect.stringContaining("posthog-recorder.js"),
          }),
        );
      },
    );
    yield* recorderStarted(page);
    const sessionId = yield* inPage(page, "posthog.get_session_id()");
    yield* page.locator("input[name=search]").fill("scarves");
    yield* page.locator("#check-out").click();
    yield* poll(recordingStatus(sessionId), (status) => {
      expect(status).toBe(200);
    });
    yield* poll(
      eventCount(
        `event = '$exception' and $session_id = ${literal(sessionId)}
          and properties like '%Checkout total is undefined%'`,
      ),
      (count) => {
        expect(count).toBe(1);
      },
    );
    return scripts;
  });

test.describe(() => {
  test.layer(e2eProject("lazy-scripts", { recording: true }))((it) => {
    it.describe.configure({ mode: "serial" });

    it.effect(
      "array.js loads its lazy scripts of its own version from OpenHawk, then records and captures the error",
      () =>
        Effect.gen(function* run() {
          const scripts = yield* loadLazyScripts({}, false);
          if (yield* strictByDefault) {
            expect(scripts).toContainEqual({
              status: "200",
              url: `${VERSIONED}posthog-recorder.js`,
              license: LICENSE,
            });
          }
          expect(
            scripts.filter(
              (script) => !served(script) || !ofInstalledVersion(script.url),
            ),
          ).toEqual([]);
        }),
    );

    it.effect(
      "without strict script versioning, array.js loads them as /static/<file>?v=<version>, answered with OpenHawk's pinned posthog-js",
      () =>
        Effect.gen(function* run() {
          const scripts = yield* loadLazyScripts({ versioning: "off" }, false);
          expect(
            scripts.filter(
              (script) => !served(script) || !LEGACY.test(script.url),
            ),
          ).toEqual([]);
        }),
    );

    it.effect(
      "answers a script of any version with OpenHawk's pinned posthog-js bytes, cached for five minutes",
      () =>
        Effect.gen(function* run() {
          const bytes = yield* installedRecorder;
          for (const path of [
            "/static/recorder.js?v=1.395.0",
            "/static/1.395.0/recorder.js",
            `/static/recorder.js?v=${version}`,
            `${VERSIONED}recorder.js`,
          ]) {
            expect(yield* fetched(path)).toEqual({
              status: 200,
              cacheControl: "public, max-age=300",
              bytes,
            });
          }
        }),
    );

    it.effect(
      "answers every installed posthog-js script, its LICENSE and the third-party notices, and no other file",
      () =>
        Effect.gen(function* run() {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const installedPackage = yield* path.fromFileUrl(
            new URL("../node_modules/posthog-js/", import.meta.url),
          );
          const files = [
            ...(yield* fs.readDirectory(path.join(installedPackage, "dist")))
              .filter((name) => name.endsWith(".js"))
              .map((name) => ({
                url: `/static/${name}`,
                file: path.join(installedPackage, "dist", name),
                type: "text/javascript; charset=utf-8",
              })),
            ...["/static/LICENSE.txt", `${VERSIONED}LICENSE.txt`].map(
              (url) => ({
                url,
                file: path.join(installedPackage, "LICENSE"),
                type: "text/plain; charset=utf-8",
              }),
            ),
            {
              url: "/static/THIRD_PARTY_NOTICES.md",
              file: yield* path.fromFileUrl(
                new URL("../THIRD_PARTY_NOTICES.md", import.meta.url),
              ),
              type: "text/plain; charset=utf-8",
            },
            {
              url: `/static/recorder.js?v=${version}&t=42`,
              file: path.join(installedPackage, "dist", "recorder.js"),
              type: "text/javascript; charset=utf-8",
            },
          ];
          for (const { url, file, type } of files) {
            const response = yield* HttpClient.get(`${OPENHAWK_URL}${url}`);
            expect({
              url,
              status: response.status,
              type: response.headers["content-type"],
              bytes: new Uint8Array(yield* response.arrayBuffer),
            }).toEqual({
              url,
              status: 200,
              type,
              bytes: new Uint8Array(yield* fs.readFile(file)),
            });
          }
          for (const url of [
            "/static/surveys.js.map",
            "/static/package.json",
            "/static/LICENSE",
            "/static/no-such-bundle.js",
            "/static/__proto__",
            "/static/nested/inner/x.js",
          ]) {
            const response = yield* HttpClient.get(`${OPENHAWK_URL}${url}`);
            expect({ url, status: response.status }).toEqual({
              url,
              status: 404,
            });
          }
        }),
    );

    it.effect(
      "when a versioned script fails, posthog-js falls back to ?v=, which OpenHawk answers with its pinned posthog-js",
      () =>
        Effect.gen(function* run() {
          const scripts = yield* loadLazyScripts({}, true);
          if (yield* strictByDefault) {
            expect(scripts).toContainEqual(
              expect.objectContaining({
                status: "503",
                url: `${VERSIONED}posthog-recorder.js`,
              }),
            );
          }
          expect(scripts).toContainEqual(
            expect.objectContaining({
              status: "200",
              url: `/static/posthog-recorder.js?v=${version}`,
            }),
          );
          expect(
            scripts.filter(
              (script) =>
                !script.url.startsWith(VERSIONED) &&
                (!served(script) || !LEGACY.test(script.url)),
            ),
          ).toEqual([]);
        }),
    );
  });
});
