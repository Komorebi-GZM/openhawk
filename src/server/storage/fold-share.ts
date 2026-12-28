import type { Page } from "./basin-page.ts";

export const PAGES_PER_RUN = 320;
export const TICK_DEADLINE_MS = 45_000;
const MAIN_SHARE = 3 / 4;

const sumOf = (values: Iterable<number>) => {
  let sum = 0;
  for (const value of values) {
    sum += value;
  }
  return sum;
};

export const foldShare = (
  open: Iterable<number>,
  deleted: ReadonlySet<number>,
  pages: number,
) => {
  const lanes = new Set(open);
  const used = new Map<number, number>();
  let usedBeforeLane = 0;
  const projects = () =>
    Math.max(2, lanes.size + 1, new Set([...used.keys(), ...lanes]).size);
  return {
    skips: (projectId: unknown) =>
      lanes.has(Number(projectId)) || deleted.has(Number(projectId)),
    spend: ({ bytesOf = new Map() }: Pick<Page, "bytesOf">, ms: number) => {
      const share = Math.max(ms / TICK_DEADLINE_MS, 1 / pages);
      const bytes = sumOf(bytesOf.values());
      for (const [project, size] of bytesOf) {
        const projectId = Number(project);
        used.set(
          projectId,
          (used.get(projectId) ?? 0) + (share * size) / bytes,
        );
      }
    },
    flooding: () => {
      const all = sumOf(used.values());
      return all < 1 / 2
        ? []
        : [...used].flatMap(([projectId, share]) =>
            share >= all / projects() &&
            !lanes.has(projectId) &&
            !deleted.has(projectId)
              ? [projectId]
              : [],
          );
    },
    open: (projectId: number) => {
      lanes.add(projectId);
      usedBeforeLane += used.get(projectId) ?? 0;
    },
    isUsed: () =>
      lanes.size > 0 && sumOf(used.values()) - usedBeforeLane >= MAIN_SHARE,
  };
};
