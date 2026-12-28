const BATCH_FIELDS: ReadonlySet<string> = new Set([
  "created_at",
  "historical_migration",
  "capture_internal",
  "batch",
]);
const EVENT_FIELDS: ReadonlySet<string> = new Set([
  "event",
  "uuid",
  "distinct_id",
  "timestamp",
  "session_id",
  "window_id",
  "options",
  "properties",
]);
const BATCH_DEPTH = 1;
const EVENT_DEPTH = 3;

const endOfString = (json: string, start: number) => {
  let at = start + 1;
  while (at < json.length && json[at] !== '"') {
    at += json[at] === "\\" ? 2 : 1;
  }
  return at + 1;
};

export const repeatedField = (validJson: string): string | undefined => {
  const colon = /\s*:/uy;
  const ofBatch = new Set<string>();
  let ofEvent = new Set<string>();
  let batchKey = "";
  let depth = 0;
  let at = 0;
  while (at < validJson.length) {
    const char = validJson[at];
    const start = at;
    at = char === '"' ? endOfString(validJson, start) : start + 1;
    if (char === "{" || char === "[") {
      depth += 1;
      if (depth === EVENT_DEPTH) {
        ofEvent = new Set();
      }
    } else if (char === "}" || char === "]") {
      depth -= 1;
    } else if (
      char === '"' &&
      (depth === BATCH_DEPTH || (depth === EVENT_DEPTH && batchKey === "batch"))
    ) {
      colon.lastIndex = at;
      if (colon.test(validJson)) {
        const key = String(JSON.parse(validJson.slice(start, at)));
        const [fields, seen] =
          depth === BATCH_DEPTH
            ? [BATCH_FIELDS, ofBatch]
            : [EVENT_FIELDS, ofEvent];
        if (seen.has(key)) {
          return key;
        }
        if (fields.has(key)) {
          seen.add(key);
        }
        if (depth === BATCH_DEPTH) {
          batchKey = key;
        }
      }
    }
  }
  return undefined;
};
