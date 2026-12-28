export const lastWhere = (
  from: number,
  to: number,
  holds: (index: number) => boolean,
): number | undefined => {
  let low = from;
  let high = to;
  let found: number | undefined;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (holds(middle)) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
};
