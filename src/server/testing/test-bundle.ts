import { runInNewContext } from "node:vm";
import { zstdCompressSync } from "node:zlib";

import { Context, Effect, FileSystem, Layer, Path } from "effect";
import { build } from "vite";

export const CHECKOUT_SOURCE = `interface Cart {
  readonly items: readonly { readonly price: number }[];
}

export function totalOf(cart: Cart): number {
  let total = 0;
  for (const item of cart.items) {
    total += priceWithTax(item.price);
  }
  return total;
}

function priceWithTax(price: number): number {
  if (price < 0) {
    throw new RangeError(\`negative price \${price}\`);
  }
  return price * 1.2;
}

export class Register {
  public ring(cart: Cart): number {
    return totalOf(cart);
  }
}

export const checkout = (cart: Cart) => ({ total: new Register().ring(cart) });
`;

export interface TestBundle {
  readonly dir: string;
  readonly script: string;
  readonly map: string;
}

export const buildTestBundle = Effect.fn("buildTestBundle")(
  function* buildTestBundle(root: string, source: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const src = path.join(root, "src");
    const dir = path.join(root, "dist");
    yield* fs.makeDirectory(src, { recursive: true });
    yield* fs.writeFileString(path.join(src, "checkout.ts"), source);
    yield* Effect.promise(() =>
      build({
        root,
        logLevel: "silent",
        configFile: false,
        build: {
          outDir: dir,
          emptyOutDir: true,
          minify: true,
          sourcemap: true,
          lib: {
            entry: path.join(src, "checkout.ts"),
            formats: ["iife"],
            name: "shop",
            fileName: () => "checkout.js",
          },
        },
      }),
    );
    const bundle: TestBundle = {
      dir,
      script: yield* fs.readFileString(path.join(dir, "checkout.js")),
      map: yield* fs.readFileString(path.join(dir, "checkout.js.map")),
    };
    return bundle;
  },
);

export const scopedTestBundle = Effect.fn("scopedTestBundle")(
  function* scopedTestBundle(prefix: string, source: string) {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix }),
    );
    return yield* buildTestBundle(root, source);
  },
);

export interface StackFrame {
  readonly function: string;
  readonly lineno: number;
  readonly colno: number;
}

const FRAME =
  /^\s*at (?:new )?(?<fn>\S+) \(checkout\.js:(?<line>\d+):(?<col>\d+)\)$/u;

const framesOf = (stack: string): StackFrame[] =>
  stack.split("\n").flatMap((line): StackFrame[] => {
    const match = FRAME.exec(line)?.groups;
    return match?.["fn"] === undefined
      ? []
      : [
          {
            function: match["fn"],
            lineno: Number(match["line"]),
            colno: Number(match["col"]),
          },
        ];
  });

export const throwFromCheckout = (script: string) =>
  Effect.try({
    try: () => {
      runInNewContext(
        `${script}\nshop.checkout({ items: [{ price: -1 }] });`,
        {},
        { filename: "checkout.js" },
      );
    },
    catch: (error): string =>
      typeof error === "object" &&
      error !== null &&
      "stack" in error &&
      typeof error.stack === "string"
        ? error.stack
        : "",
  }).pipe(
    Effect.match({
      onSuccess: (): StackFrame[] => [],
      onFailure: framesOf,
    }),
  );

const MAGIC = "posthog_error_tracking";

const u32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
};

const u64 = (value: number): Buffer => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
};

const sourceAndMapPayload = (source: string, map: string): Buffer => {
  const sourceBytes = Buffer.from(source);
  const mapBytes = Buffer.from(map);
  return Buffer.concat([
    u64(sourceBytes.length),
    sourceBytes,
    u64(mapBytes.length),
    mapBytes,
  ]);
};

export const symbolSet = (
  source: string,
  map: string,
  options: { readonly version?: 1 | 2; readonly compression?: 0 | 1 } = {},
): Uint8Array<ArrayBuffer> => {
  const version = options.version ?? 2;
  const compression = options.compression ?? 1;
  const payload = sourceAndMapPayload(source, map);
  const header = [Buffer.from(MAGIC), u32(version), u32(2)];
  if (version === 1) {
    return new Uint8Array(Buffer.concat([...header, payload]));
  }
  return new Uint8Array(
    Buffer.concat([
      ...header,
      Buffer.from([compression]),
      compression === 1 ? zstdCompressSync(payload) : payload,
    ]),
  );
};

export class CheckoutBundle extends Context.Service<
  CheckoutBundle,
  { readonly bundle: TestBundle; readonly frames: StackFrame[] }
>()("openhawk/test/CheckoutBundle") {}

export const checkoutBundleLayer = (prefix: string) =>
  Layer.effect(
    CheckoutBundle,
    Effect.gen(function* makeCheckoutBundle() {
      const bundle = yield* scopedTestBundle(prefix, CHECKOUT_SOURCE);
      return { bundle, frames: yield* throwFromCheckout(bundle.script) };
    }),
  );
