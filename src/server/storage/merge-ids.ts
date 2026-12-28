import type { IngestEvent } from "../ingest/envelope.ts";
import { scalarText } from "./values.ts";

const quoted = (ids: readonly string[]): readonly string[] =>
  ids.flatMap((id) => [id, `'${id}'`, `"${id}"`]);

const ILLEGAL_ANY_CASE = new Set(
  quoted([
    "anonymous",
    "guest",
    "distinctid",
    "distinct_id",
    "id",
    "not_authenticated",
    "email",
    "undefined",
    "true",
    "false",
  ]),
);

const ILLEGAL_EXACT = new Set(
  quoted([
    "[object Object]",
    "NaN",
    "None",
    "none",
    "null",
    "0",
    "undefined",
    "$posthog_cookieless",
  ]),
);

const MAX_MERGE_ID_CODE_POINTS = 400;

const LAST_SINGLE_UNIT_CODE_POINT = 0xff_ff;

const codePoints = (id: string): number => {
  let count = 0;
  let index = 0;
  while (index < id.length) {
    const point = id.codePointAt(index) ?? 0;
    index += point > LAST_SINGLE_UNIT_CODE_POINT ? 2 : 1;
    count += 1;
  }
  return count;
};

export const tooLongToStore = (id: string): boolean =>
  codePoints(id) > MAX_MERGE_ID_CODE_POINTS;

const unmergeable = (id: string): boolean =>
  id.trim() === "" ||
  ILLEGAL_ANY_CASE.has(id.toLowerCase()) ||
  ILLEGAL_EXACT.has(id) ||
  id.includes("\u0000") ||
  tooLongToStore(id);

const asId = (value: unknown): string | null => scalarText(value) ?? null;

const ALIAS_EVENTS = new Set(["$create_alias", "$merge_dangerously"]);

interface Merge {
  readonly source: string;
  readonly allowIdentified: boolean;
}

const mergeSource = (event: IngestEvent): string | null => {
  if (ALIAS_EVENTS.has(event.event)) {
    return asId(event.properties["alias"]);
  }
  if (event.event === "$identify") {
    return asId(event.properties["$anon_distinct_id"]);
  }
  return null;
};

export const mergeOf = (event: IngestEvent): Merge | null => {
  const source = mergeSource(event);
  if (
    source === null ||
    source === event.distinctId ||
    unmergeable(source) ||
    unmergeable(event.distinctId)
  ) {
    return null;
  }
  return {
    source,
    allowIdentified: event.event === "$merge_dangerously",
  };
};
