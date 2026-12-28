type Stamp = { mono: number; wall: number };
type Erasure = { expires: number; wallExpires: number; erased: boolean };
const ERASURE_ENTRIES = 4096;
const ANSWER_MS = 30_000;
const erasureKey = (projectId: number, sessionId: string) =>
  JSON.stringify([projectId, sessionId]);

export class ErasureAnswers {
  private readonly entries = new Map<string, Erasure>();
  private readonly last: () => Stamp | undefined;
  public constructor(last: () => Stamp | undefined) {
    this.last = last;
  }
  public clear() {
    this.entries.clear();
  }
  private freshErased(key: string) {
    const known = this.entries.get(key);
    const last = this.last();
    return (
      known?.erased === true &&
      last !== undefined &&
      last.mono < known.expires &&
      last.wall < known.wallExpires
    );
  }
  public known(projectId: number, sessions: readonly string[], start: Stamp) {
    const erased = new Set<string>();
    const missing: string[] = [];
    for (const session of sessions) {
      const known = this.entries.get(erasureKey(projectId, session));
      if (
        known &&
        start.mono < known.expires &&
        start.wall < known.wallExpires
      ) {
        if (known.erased) {
          erased.add(session);
        }
      } else {
        missing.push(session);
      }
    }
    return { erased, missing };
  }
  public note(
    projectId: number,
    sessions: readonly string[],
    erased: ReadonlySet<string>,
    start: Stamp,
    seen: Stamp,
  ): ReadonlySet<string> {
    const expiry = {
      mono: start.mono + ANSWER_MS,
      wall: start.wall + ANSWER_MS,
    };
    if (seen.mono >= expiry.mono || seen.wall >= expiry.wall) {
      return erased;
    }
    const batch = new Set(sessions.map((id) => erasureKey(projectId, id)));
    const kept = new Set(
      sessions.filter((id) => this.freshErased(erasureKey(projectId, id))),
    );
    for (const session of sessions) {
      const key = erasureKey(projectId, session);
      if (kept.has(session)) {
        if (erased.has(session)) {
          this.entries.set(key, {
            expires: expiry.mono,
            wallExpires: expiry.wall,
            erased: true,
          });
        }
        continue;
      }
      this.entries.delete(key);
      if (this.entries.size >= ERASURE_ENTRIES) {
        let victim: string | undefined;
        for (const candidate of this.entries.keys()) {
          if (!batch.has(candidate)) {
            victim = candidate;
            break;
          }
        }
        if (victim === undefined) {
          continue;
        }
        this.entries.delete(victim);
      }
      this.entries.set(key, {
        expires: expiry.mono,
        wallExpires: expiry.wall,
        erased: erased.has(session),
      });
    }
    return new Set([...kept, ...sessions.filter((id) => erased.has(id))]);
  }
  public withErased<Row extends { readonly id: number }>(
    row: Row | null,
    sessions: readonly string[],
    erased: ReadonlySet<string>,
  ) {
    const all = new Set(erased);
    for (const session of row === null ? [] : sessions) {
      if (this.freshErased(erasureKey(row?.id ?? 0, session))) {
        all.add(session);
      }
    }
    return { row, erased: all };
  }
}
