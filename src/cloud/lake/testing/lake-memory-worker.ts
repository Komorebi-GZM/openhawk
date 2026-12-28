import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { parentPort } from "node:worker_threads";

import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { DEFAULT_LAKE_RESPONSE_BYTES, runLakeQuery } from "../lake-sql.ts";

setFlagsFromString("--expose-gc");
const collect = (): void => {
  const gc: unknown = runInNewContext("gc");
  if (typeof gc === "function") {
    Reflect.apply(gc, undefined, []);
    Reflect.apply(gc, undefined, []);
  }
};

const COLUMNS = Array.from({ length: 180 }, (_unused, index) => `c${index}`);
const row = JSON.stringify(
  Object.fromEntries(COLUMNS.map((name) => [name, ""])),
);
const HEAD = `{"success":true,"result":{"schema":${JSON.stringify(COLUMNS.map((name) => ({ name })))},"rows":[${row}`;
const TAIL = "]}}";
const ROWS_PER_PIECE = 50;
const piece = `,${row}`.repeat(ROWS_PER_PIECE);
const PIECES = Math.floor(
  (DEFAULT_LAKE_RESPONSE_BYTES - HEAD.length - TAIL.length) / piece.length,
);

const encoder = new TextEncoder();
let sent = 0;
let heldBytes = 0;
collect();
const before = process.memoryUsage().arrayBuffers;
const answer = new ReadableStream<Uint8Array>({
  start: (controller) => {
    controller.enqueue(encoder.encode(HEAD));
  },
  pull: (controller) => {
    if (sent < PIECES) {
      sent += 1;
      controller.enqueue(encoder.encode(piece));
      return;
    }
    collect();
    heldBytes = process.memoryUsage().arrayBuffers - before;
    controller.enqueue(encoder.encode(TAIL));
    controller.close();
  },
});

const { rows } = await Effect.runPromise(
  runLakeQuery(
    {
      bucket: {
        get: () => Promise.resolve(null),
        head: () => Promise.resolve(null),
      },
      catalog: {
        accountId: "test",
        bucket: "test",
        warehouse: "test",
        catalogUri: "https://fixture.invalid/catalog",
        sqlUrl: "https://fixture.invalid/sql",
      },
      token: "fixture",
    },
    "SELECT 1",
  ).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(answer)),
        ),
      ),
    ),
  ),
);
parentPort?.postMessage(
  { rows: rows.length, sentRows: 1 + PIECES * ROWS_PER_PIECE, heldBytes },
  [],
);
