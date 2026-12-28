import type { ProjectWrites } from "./compute/project.ts";

export interface ProjectFold {
  readonly projectId: number;
  readonly writes: ProjectWrites;
}

export const rowsOf = <Item>(
  folds: readonly ProjectFold[],
  itemsOf: (writes: ProjectWrites) => readonly Item[],
  toRow: (item: Item, projectId: number) => readonly unknown[],
): (readonly unknown[])[] =>
  folds.flatMap(({ projectId, writes }) =>
    itemsOf(writes).map((item) => toRow(item, projectId)),
  );
