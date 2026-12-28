import { NodeServices, NodeSocket } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { expect } from "effect-playwright/test";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { OPENHAWK_URL, lakeRows, literal, poll } from "../openhawk.ts";
import { CONTROL_URL } from "./endpoints.ts";
import { FakePostHog } from "./fake-posthog.ts";
import type { Received } from "./fake-posthog.ts";

export const uuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());

const NOW = "2026-12-18T12:00:00.000Z";

export const encoded = (value: unknown) =>
  new TextEncoder().encode(
    typeof value === "string" ? value : JSON.stringify(value),
  );

export const gzip = (text: string) =>
  Effect.promise(() =>
    new Response(
      new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  ).pipe(Effect.map((buffer) => new Uint8Array(buffer)));

export const event = (
  token: string,
  distinctId: string,
  name = "$pageview",
) => ({
  token,
  event: name,
  distinct_id: distinctId,
  timestamp: NOW,
  properties: { $current_url: "https://shop.test/", $lib: "web" },
});

interface Sent {
  readonly status: number;
  readonly body: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export const sendTo = (
  origin: string,
  method: "GET" | "POST",
  path: string,
  headers: Readonly<Record<string, string>>,
  body?: Uint8Array,
) =>
  Effect.gen(function* () {
    const request = HttpClientRequest.make(method)(`${origin}${path}`).pipe(
      HttpClientRequest.setHeaders(headers),
    );
    const response = yield* HttpClient.execute(
      body === undefined
        ? request
        : HttpClientRequest.bodyUint8Array(
            request,
            body,
            headers["content-type"],
          ),
    ).pipe(Effect.provideService(HttpClient.TracerPropagationEnabled, false));
    const sent: Sent = {
      status: response.status,
      body: yield* response.text,
      headers: response.headers,
    };
    return sent;
  });

export const send = (
  method: "GET" | "POST",
  path: string,
  headers: Readonly<Record<string, string>>,
  body?: Uint8Array,
) => sendTo(OPENHAWK_URL, method, path, headers, body);

const StoredEvent = Schema.Struct({ event: Schema.String });

export const stored = (distinctId: string) =>
  lakeRows(
    `select event from events where distinct_id = ${literal(distinctId)}`,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(StoredEvent))));

export const countryOf = (distinctId: string) =>
  lakeRows(
    `select properties.$geoip_country_code as country from events where distinct_id = ${literal(distinctId)}`,
  ).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ country: Schema.NullOr(Schema.String) })),
      ),
    ),
  );

export const storedTimes = (distinctId: string) =>
  lakeRows(
    `select timestamp from events where distinct_id = ${literal(distinctId)}`,
  ).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ timestamp: Schema.String })),
      ),
    ),
    Effect.map((rows) => rows.map((row) => Date.parse(row.timestamp))),
  );

export const storedOnce = (distinctId: string, name: string) =>
  poll(stored(distinctId), (rows) => {
    expect(rows.map((row) => row.event)).toEqual([name]);
  });

export const onlyRequest = Effect.gen(function* () {
  const fake = yield* FakePostHog;
  const received = yield* fake.received;
  expect(received).toHaveLength(1);
  const [only] = received;
  if (only === undefined) {
    return yield* Effect.die(new Error("PostHog got no request"));
  }
  return only;
});

export const SDK_HEADERS = {
  "content-type": "text/plain",
  traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) shop-test",
  origin: "https://shop.test",
  referer: "https://shop.test/pricing",
};

export const forwarded = (
  received: Received,
  sent: Readonly<Record<string, string>>,
) =>
  Object.fromEntries(
    Object.keys(sent).map((name) => [name, received.headers[name]]),
  );

export const relay = (action: "stall" | "resume") =>
  HttpClient.execute(HttpClientRequest.post(`${CONTROL_URL}/${action}`)).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
  );

export const workerLogs = HttpClient.execute(
  HttpClientRequest.get(`${CONTROL_URL}/logs`),
).pipe(
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.flatMap((response) => response.text),
);

export const clearWorkerLogs = HttpClient.execute(
  HttpClientRequest.make("DELETE")(`${CONTROL_URL}/logs`),
).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.asVoid);

export const directToApp = Effect.gen(function* () {
  const port = yield* HttpClient.execute(
    HttpClientRequest.get(`${CONTROL_URL}/app-port`),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const token = yield* spawner.string(
    ChildProcess.make("pnpm", ["exec", "everyapp", "dev", "token"]),
  );
  return { port: Number(port), identity: token.trim() };
}).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

export const startUpload = (
  target: { readonly port: number; readonly identity: string },
  path: string,
  length: number,
) =>
  Effect.gen(function* () {
    const socket = yield* NodeSocket.makeNet({
      host: "127.0.0.1",
      port: target.port,
    });
    yield* socket.reader;
    const writer = yield* socket.writer;
    yield* writer.write(
      encoded(
        [
          `POST ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${String(target.port)}`,
          `x-everyapp-identity: ${target.identity}`,
          "Content-Type: text/plain",
          `Content-Length: ${String(length)}`,
          "",
          "",
        ].join("\r\n"),
      ),
    );
    return writer;
  });
