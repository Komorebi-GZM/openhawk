import { deflateSync, gzipSync, zstdCompressSync } from "node:zlib";

import { Effect } from "effect";

import type { Sent, TestResources } from "../testing/app.ts";
import * as app from "../testing/app.ts";
import type { IngestEvent } from "./envelope.ts";
import { EventSink } from "./event-sink.ts";

const NOW = "2026-12-08T12:00:00.000Z";
export const UUID_A = "0193f6d2-7c1e-7000-8000-00000000000a";
export const UUID_B = "0193f6d2-7c1e-7000-8000-00000000000b";
export const MAX = 6 * 1024 * 1024;
export const WIRE_MAX = 6 * 1024 * 1024;

export const headers = (
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> => {
  const all: Record<string, string | undefined> = {
    authorization: "Bearer phc_v1",
    "content-type": "application/json",
    "user-agent": "posthog-node/6.8.3",
    "posthog-sdk-info": "posthog-node/6.8.3",
    "posthog-attempt": "1",
    "posthog-request-id": "0193f6d2-7c1e-7000-8000-0000000000ff",
    "posthog-request-timestamp": NOW,
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(all).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]],
    ),
  );
};

export const event = (fields: Record<string, unknown> = {}) => ({
  event: "signed_up",
  uuid: UUID_A,
  distinct_id: "user-1",
  timestamp: NOW,
  options: {},
  properties: { plan: "pro" },
  ...fields,
});

export const body = (batch: readonly unknown[]) =>
  JSON.stringify({ created_at: NOW, batch });

export const capturing = () => {
  const written: IngestEvent[] = [];
  const sink = EventSink.of({
    write: (events) =>
      Effect.sync(() => {
        written.push(...events);
      }),
  });
  return { written, sink };
};

export const post = (
  init: {
    readonly body?: BodyInit;
    readonly headers?: Record<string, string>;
    readonly path?: string;
    readonly method?: Sent["method"];
  },
  resources: Partial<TestResources> = { sink: capturing().sink },
) =>
  app.call(
    init.path ?? "/i/v1/analytics/events",
    {
      method: init.method ?? "POST",
      headers: init.headers ?? headers(),
      ...(init.body === undefined ? {} : { body: init.body }),
    },
    resources,
  );

export const compress = (text: string, format: "gzip" | "deflate" | "zstd") => {
  const compressed = {
    gzip: gzipSync,
    deflate: deflateSync,
    zstd: zstdCompressSync,
  }[format](text);
  return new Uint8Array(compressed);
};
