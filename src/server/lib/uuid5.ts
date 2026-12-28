import { Effect, Result } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";

import { formatUuid } from "./uuid.ts";

const VERSION_5 = 0x50;
const RFC_4122_VARIANT = 0x80;

const nameInput = (
  namespace: string,
  name: string,
): Uint8Array<ArrayBuffer> => {
  const namespaceBytes = Result.getOrThrow(
    Hex.decode(namespace.replaceAll("-", "")),
  );
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(
    new ArrayBuffer(namespaceBytes.length + nameBytes.length),
  );
  input.set(namespaceBytes);
  input.set(nameBytes, namespaceBytes.length);
  return input;
};

const formatted = (hash: Uint8Array): string => {
  const bytes = hash.slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | VERSION_5;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | RFC_4122_VARIANT;
  return formatUuid(Hex.encode(bytes));
};

export const uuid5 = (namespace: string, name: string) =>
  Effect.map(
    Digest.Digest.use((digest) =>
      digest.digest(Digest.sha1, nameInput(namespace, name)),
    ),
    formatted,
  );

export const uuid5WebCrypto = (namespace: string, name: string) =>
  Effect.map(
    Effect.promise(() =>
      crypto.subtle.digest("SHA-1", nameInput(namespace, name)),
    ),
    (hash) => formatted(new Uint8Array(hash)),
  );
