import type { FoldAttempts } from "../storage/fold-attempts.ts";
import { storedAttempts } from "../storage/fold-attempts.ts";

export const memoryAttempts = (): FoldAttempts["Service"] => {
  const saved = new Map<string, unknown>();
  return storedAttempts({
    get: (key) => Promise.resolve(structuredClone(saved.get(key))),
    put: (key, value) => {
      saved.set(key, structuredClone(value));
      return Promise.resolve();
    },
    delete: (key) => Promise.resolve(saved.delete(key)),
    sync: () => Promise.resolve(),
  });
};
