export const tagsOf = (names: readonly string[]): readonly string[] =>
  [...new Set(names.map((name) => name.trim().toLowerCase()))]
    .filter((name) => name !== "")
    .toSorted();
