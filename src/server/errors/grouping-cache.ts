import { Digest } from "effect/crypto";

import type { Exception } from "../../shared/exception.ts";
import { normalizeMessage } from "./fingerprint.ts";

// Never retain event properties or source text.
export const stackKey = (exceptions: readonly Exception[]) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(
        JSON.stringify(
          exceptions.map((exception) => [
            exception.type,
            (exception.stacktrace?.frames?.length ?? 0) > 0
              ? exception.stacktrace?.frames
              : normalizeMessage(exception.value ?? ""),
          ]),
        ),
      ),
    ),
  );

interface Decision {
  readonly fingerprint: string;
  readonly until: number;
}

export class GroupingCache {
  private readonly entries = new Map<string, Decision>();

  public choose(
    projectId: number,
    stack: string,
    candidate: string,
    mapped: boolean,
    now: number,
  ): string {
    const key = `${projectId}:stack:${stack}`;
    const alias = `${projectId}:mapped:${candidate}`;
    const prior = this.entries.get(key);
    const linked = mapped ? this.entries.get(alias) : undefined;
    const activeLink = linked && linked.until > now ? linked : undefined;
    const decision =
      prior && prior.until > now
        ? prior
        : (activeLink ?? { fingerprint: candidate, until: now + 60_000 });
    this.entries.set(key, decision);
    if (
      mapped &&
      decision.fingerprint !== candidate &&
      activeLink === undefined
    ) {
      this.entries.set(alias, decision);
    }
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= 4096) {
        break;
      }
      this.entries.delete(oldest);
    }
    return decision.fingerprint;
  }
}
