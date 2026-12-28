import type { FoldEvent, ProjectRows } from "./page.ts";

export const eventCount = (projects: readonly ProjectRows[]): number =>
  projects.reduce((total, { captured }) => total + captured.length, 0);

export const splitEvents = (
  projects: readonly ProjectRows[],
  limit: number,
): readonly [part: readonly ProjectRows[], rest: readonly ProjectRows[]] => {
  const part: ProjectRows[] = [];
  const rest: ProjectRows[] = [];
  let left = limit;
  for (const project of projects) {
    const taken: readonly FoldEvent[] = project.captured.slice(0, left);
    left -= taken.length;
    if (taken.length > 0) {
      part.push({
        ...project,
        captured: taken,
        blocks: [],
        cleanup: [],
      });
    }
    rest.push({ ...project, captured: project.captured.slice(taken.length) });
  }
  return [part, rest];
};
