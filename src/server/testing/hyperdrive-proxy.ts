import { createServer, connect } from "node:net";
import type { Socket } from "node:net";

import { ConfigProvider, Effect, Redacted } from "effect";

import { testDatabaseUrl } from "./test-database.ts";

const CANCEL_REQUEST_CODE = 80_877_102;

const isCancelRequest = (first: Buffer) =>
  first.length >= 8 && first.readInt32BE(4) === CANCEL_REQUEST_CODE;

const proxyTo = (host: string, port: number) =>
  Effect.acquireRelease(
    Effect.callback<{
      readonly port: number;
      readonly clients: () => number;
      readonly loseReply: (tag: string) => void;
      readonly close: () => void;
    }>((resume) => {
      const sockets = new Set<Socket>();
      const clients = new Set<Socket>();
      let lost: string | undefined;
      const track = (socket: Socket) => {
        sockets.add(socket);
        socket.on("close", () => {
          sockets.delete(socket);
        });
        socket.on("error", () => {
          socket.destroy();
        });
      };
      const server = createServer((client) => {
        track(client);
        clients.add(client);
        client.on("close", () => {
          clients.delete(client);
        });
        client.once("data", (first) => {
          if (isCancelRequest(first)) {
            client.destroy();
            return;
          }
          const upstream = connect(port, host);
          track(upstream);
          upstream.write(first);
          client.pipe(upstream, { end: false });
          upstream.on("data", (reply: Buffer) => {
            if (lost !== undefined && reply.includes(lost)) {
              lost = undefined;
              client.destroy();
            }
          });
          upstream.pipe(client);
          client.on("close", () => {
            upstream.unpipe(client);
            upstream.resume();
          });
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resume(
          Effect.succeed({
            port:
              typeof address === "object" && address !== null
                ? address.port
                : 0,
            clients: () => clients.size,
            loseReply: (tag) => {
              lost = tag;
            },
            close: () => {
              for (const socket of sockets) {
                socket.destroy();
              }
              server.close();
            },
          }),
        );
      });
    }),
    (proxy) => Effect.sync(proxy.close),
  );

export const hyperdriveProxy = Effect.gen(function* viaPooler() {
  const url = new URL(Redacted.value(yield* testDatabaseUrl));
  const proxy = yield* proxyTo(
    url.hostname,
    url.port === "" ? 5432 : Number(url.port),
  );
  url.hostname = "127.0.0.1";
  url.port = String(proxy.port);
  return {
    url: url.href,
    clients: Effect.sync(proxy.clients),
    loseReply: (tag: string) =>
      Effect.sync(() => {
        proxy.loseReply(tag);
      }),
  };
}).pipe(
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  Effect.orDie,
);
