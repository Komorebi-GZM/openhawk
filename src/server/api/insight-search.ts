import type { InsightText } from "../../dashboards/dashboards.ts";
import { lowered } from "../../db/postgres-text.ts";

const NAME_THRESHOLD = 0.3;
const DESCRIPTION_THRESHOLD = 0.4;
const DESCRIPTION_WEIGHT = 0.5;
const COMPARED_CHARS = 10_000;

const trigramsOf = (text: string): readonly string[] =>
  (lowered(text).match(/[\p{L}\p{N}]+/gu) ?? []).flatMap((word) => {
    const letters = [" ", " ", ...(word.match(/[^]/gu) ?? []), " "];
    return letters
      .slice(2)
      .map((_letter, at) => letters.slice(at, at + 3).join(""));
  });

const similarity = (term: ReadonlySet<string>, text: readonly string[]) => {
  const trigrams = new Set(text);
  const all = new Set([...term, ...trigrams]).size;
  return all === 0 ? 0 : Math.fround((term.size + trigrams.size - all) / all);
};

const wordSimilarity = (term: ReadonlySet<string>, text: readonly string[]) => {
  const extent = new Set<string>();
  let best = 0;
  for (const trigram of text) {
    extent.delete(trigram);
    extent.add(trigram);
    if (term.has(trigram)) {
      const oldestFirst = [...extent];
      let shared = oldestFirst.filter((each) => term.has(each)).length;
      let highest = 0;
      let start = 0;
      for (const [at, each] of oldestFirst.entries()) {
        const found = shared / (term.size + oldestFirst.length - at - shared);
        if (found > highest) {
          highest = found;
          start = at;
        }
        shared -= term.has(each) ? 1 : 0;
      }
      for (const dropped of oldestFirst.slice(0, start)) {
        extent.delete(dropped);
      }
      best = Math.max(best, highest);
    }
  }
  return Math.fround(best);
};

type Searched = Pick<InsightText, "name" | "description"> & {
  readonly tags?: readonly string[];
};

export const bestMatches = <Row extends Searched>(
  rows: readonly Row[],
  search: string,
) => {
  const text = lowered(search);
  const term = new Set(trigramsOf(search));
  const scored = rows.map((row) => {
    const { name, description, tags = [] } = row;
    const nameTrigrams = trigramsOf(name);
    const inName = wordSimilarity(term, nameTrigrams);
    const inDescription = wordSimilarity(
      term,
      trigramsOf(description.slice(0, COMPARED_CHARS)),
    );
    return {
      row,
      exact: [name, description, ...tags].some((field) =>
        lowered(field).includes(text),
      ),
      similar: inName > NAME_THRESHOLD || inDescription > DESCRIPTION_THRESHOLD,
      score:
        inName +
        similarity(term, nameTrigrams) +
        inDescription * DESCRIPTION_WEIGHT,
    };
  });
  const match = scored.some(({ exact }) => exact) ? "exact" : "similar";
  return {
    match,
    found: scored
      .filter((each) => each[match])
      .toSorted((left, right) => right.score - left.score),
  } as const;
};

export const searchInsights = (
  insights: readonly InsightText[],
  search: string,
) => {
  const { match, found } = bestMatches(insights, search);
  return {
    match,
    ids: found
      .toSorted(
        (left, right) =>
          right.score - left.score ||
          left.row.name.localeCompare(right.row.name, "en") ||
          right.row.id - left.row.id,
      )
      .map(({ row }) => row.id),
  };
};
