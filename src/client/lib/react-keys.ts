export interface Keyed<Item> {
  readonly key: string;
  readonly item: Item;
}

export const withKeys = <Item>(
  items: readonly Item[],
  identity: (item: Item) => string,
): readonly Keyed<Item>[] => {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const id = identity(item);
    const count = seen.get(id) ?? 0;
    seen.set(id, count + 1);
    return { key: `${id}#${count}`, item };
  });
};
