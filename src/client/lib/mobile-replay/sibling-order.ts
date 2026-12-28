import type { Wireframe } from "./wireframe.ts";
import { wireframesIn } from "./wireframe.ts";

interface Placed {
  readonly parentId: number;
  readonly wireframe: Wireframe;
}

export const siblingOrder = () => {
  const childrenOf = new Map<number, readonly number[]>();

  const remember = (parentId: number, views: readonly Wireframe[]): void => {
    childrenOf.set(
      parentId,
      views.map(({ id }) => id),
    );
    for (const { id, childWireframes } of views) {
      remember(id, wireframesIn(childWireframes));
    }
  };

  const siblingsIn = (parentId: number) => childrenOf.get(parentId) ?? [];

  const reset = (bodyId: number, views: readonly Wireframe[]): void => {
    childrenOf.clear();
    remember(bodyId, views);
  };

  const remove = (id: number): void => {
    for (const [parentId, ids] of childrenOf) {
      if (ids.includes(id)) {
        childrenOf.set(
          parentId,
          ids.filter((other) => other !== id),
        );
      }
    }
  };

  const place = (changes: readonly Placed[]) => {
    const moving = new Set(changes.map(({ wireframe }) => wireframe.id));
    for (const { parentId, wireframe } of changes) {
      if (!siblingsIn(parentId).includes(wireframe.id)) {
        remove(wireframe.id);
        childrenOf.set(parentId, [...siblingsIn(parentId), wireframe.id]);
      }
      remember(wireframe.id, wireframesIn(wireframe.childWireframes));
    }
    return changes
      .map(({ parentId, wireframe }) => {
        const siblings = siblingsIn(parentId);
        const at = siblings.indexOf(wireframe.id);
        const nextId =
          siblings.slice(at + 1).find((id) => !moving.has(id)) ?? null;
        return { parentId, wireframe, at, nextId };
      })
      .toSorted((left, right) => left.at - right.at);
  };

  return { reset, remove, place };
};
