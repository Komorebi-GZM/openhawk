import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import { provisionLake } from "./live-cloudflare.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const TOKEN = "live-token-value-for-a-stub";
const BASE = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`;

type Answer = readonly [number, unknown];
type Route = (call: string, calls: readonly string[]) => Answer | undefined;

const ok = (result: unknown): Answer => [200, { success: true, result }];
const missing: Answer = [
  404,
  { success: false, errors: [{ code: 40_401, message: "not found" }] },
];

const healthy = (call: string, calls: readonly string[]): Answer => {
  if (call.startsWith("GET /pipelines/v1/")) {
    return ok([]);
  }
  if (call.startsWith("GET /r2/buckets?")) {
    return ok({ buckets: [] });
  }
  if (call.startsWith("GET /basin-catalog/")) {
    return calls.includes(`${call.replace("GET", "POST")}/delete?force=true`)
      ? missing
      : ok({ status: "active", name: "warehouse", catalog_uri: "uri" });
  }
  if (call.startsWith("GET /r2/buckets/")) {
    return ok([]);
  }
  if (call === "POST /pipelines/v1/streams") {
    return ok({ id: "stream-1", endpoint: "https://stream.invalid" });
  }
  if (call.startsWith("POST /pipelines/v1/")) {
    return ok({ id: `${call.split("/").at(-1) ?? ""}-1` });
  }
  return ok({});
};

const provisioned = (
  route: Route,
  use: (
    lake: Effect.Success<typeof provisionLake>,
  ) => Effect.Effect<unknown, unknown> = Effect.succeed,
) =>
  Effect.gen(function* provision() {
    const raw: string[] = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const call = `${request.method} ${request.url.replace(BASE, "")}`;
        raw.push(call);
        const [status, body] = route(call, raw) ?? healthy(call, raw);
        return HttpClientResponse.fromWeb(
          request,
          Response.json(body, { status }),
        );
      }),
    );
    const exit = yield* Effect.exit(
      Effect.scoped(Effect.flatMap(provisionLake, use)),
    ).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            OPENHAWK_LIVE_ACCOUNT_ID: ACCOUNT,
            OPENHAWK_LIVE_API_TOKEN: TOKEN,
          }),
        ),
      ),
    );
    const run =
      raw
        .map((call) =>
          /^POST \/basin-catalog\/(?<name>[^/]+)\/enable$/u.exec(call),
        )
        .find((found) => found !== null)?.groups?.["name"] ?? "<none>";
    const calls = raw.map((call) => call.replaceAll(run, "<run>"));
    return { exit, calls };
  });

const TEARDOWN = [
  "POST /basin-catalog/<run>/delete?force=true",
  "GET /basin-catalog/<run>",
  "GET /basin-catalog/<run>",
  "GET /r2/buckets/<run>/objects?per_page=1000",
  "DELETE /r2/buckets/<run>",
];

describe("the live lake is removed when provisioning fails part way", () => {
  it.effect("a catalog that never reads back is still deleted", () =>
    Effect.gen(function* test() {
      const { exit, calls } = yield* provisioned((call, made) =>
        call.startsWith("GET /basin-catalog/") &&
        !made.some((before) => before.includes("/delete?force=true"))
          ? ok({ status: 1 })
          : undefined,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls.slice(-TEARDOWN.length)).toEqual(TEARDOWN);
    }),
  );

  it.effect("a stream created without an endpoint is still deleted", () =>
    Effect.gen(function* test() {
      const { exit, calls } = yield* provisioned((call) =>
        call === "POST /pipelines/v1/streams"
          ? ok({ id: "stream-1" })
          : undefined,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls.slice(-TEARDOWN.length - 1)).toEqual([
        "DELETE /pipelines/v1/streams/stream-1",
        ...TEARDOWN,
      ]);
    }),
  );

  it.effect(
    "a create that may have run is not sent again, and the token is not shown",
    () =>
      Effect.gen(function* test() {
        const { exit, calls } = yield* provisioned((call) =>
          call === "POST /pipelines/v1/streams"
            ? [502, { success: false, errors: [{ code: 1, message: TOKEN }] }]
            : undefined,
        );
        expect(
          calls.filter((call) => call === "POST /pipelines/v1/streams"),
        ).toHaveLength(1);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(JSON.stringify(exit)).not.toContain(TOKEN);
        expect(calls.slice(-TEARDOWN.length)).toEqual(TEARDOWN);
      }),
  );

  it.effect("records the stream may have taken are not sent again", () =>
    Effect.gen(function* test() {
      const { exit, calls } = yield* provisioned(
        (call) =>
          call.startsWith("POST https://stream.invalid")
            ? [502, { success: false }]
            : undefined,
        ({ send }) => send([]),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(
        calls.filter((call) => call.startsWith("POST https://stream.invalid")),
      ).toHaveLength(1);
      expect(calls.slice(-TEARDOWN.length)).toEqual(TEARDOWN);
    }),
  );
});

const NOW = Date.parse("2026-12-18T12:00:00Z");
const age = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const part = (kind: string, name: string, minutes: number) => ({
  id: `${kind}-${name}`,
  name,
  created_at: age(minutes),
});

const listed = (kind: string, suffix: string) => [
  part(kind, `openhawk_live_aaaaaaaaaaaa_${suffix}`, 61),
  part(kind, `openhawk_live_bbbbbbbbbbbb_${suffix}`, 59),
  part(kind, `oh_lab_aaaaaaaaaaaa_${suffix}`, 600),
];

describe("the live lake removes what a killed run left behind", () => {
  it.effect("parts and buckets over an hour old are deleted first", () =>
    Effect.gen(function* test() {
      yield* TestClock.setTime(NOW);
      const { exit, calls } = yield* provisioned((call) => {
        if (call === "GET /pipelines/v1/pipelines?per_page=100") {
          return ok(listed("pipelines", "pipeline"));
        }
        if (call === "GET /pipelines/v1/sinks?per_page=100") {
          return ok(listed("sinks", "sink"));
        }
        if (call === "GET /pipelines/v1/streams?per_page=100") {
          return ok(listed("streams", "stream"));
        }
        return call.startsWith("GET /r2/buckets?")
          ? ok({
              buckets: [
                { name: "openhawk-live-aaaaaaaaaaaa", creation_date: age(61) },
                { name: "openhawk-live-bbbbbbbbbbbb", creation_date: age(59) },
                { name: "openhawk-live-shared", creation_date: age(600) },
              ],
            })
          : undefined;
      });
      expect(Exit.isSuccess(exit)).toBe(true);
      const created = calls.indexOf("POST /r2/buckets");
      const removed = calls
        .slice(0, created)
        .filter((call) => /^(?:DELETE|POST \S+\/delete)/u.test(call));
      expect(removed).toEqual([
        "DELETE /pipelines/v1/pipelines/pipelines-openhawk_live_aaaaaaaaaaaa_pipeline",
        "DELETE /pipelines/v1/sinks/sinks-openhawk_live_aaaaaaaaaaaa_sink",
        "DELETE /pipelines/v1/streams/streams-openhawk_live_aaaaaaaaaaaa_stream",
        "POST /basin-catalog/openhawk-live-aaaaaaaaaaaa/delete?force=true",
        "DELETE /r2/buckets/openhawk-live-aaaaaaaaaaaa",
      ]);
    }),
  );
});
