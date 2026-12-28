import { Effect, Predicate, Schema } from "effect";

export type Fields = Readonly<
  Record<string, Schema.Top & Schema.ConstraintDecoder<unknown>>
>;

export type ToolInput = Schema.ConstraintDecoder<object> & {
  readonly fields: Fields;
};

export interface Received<Args> {
  readonly args: Args;
  readonly ignored: readonly string[];
  readonly unsupported: readonly string[];
}

const PLAIN_NAME = /^(?:[a-z][a-zA-Z0-9]*|[a-z][a-z0-9_]*)$/u;

const otherCasing = (name: string): string =>
  name.includes("_")
    ? name.replaceAll(/_(?<letter>[a-z0-9])/gu, (_match, letter: string) =>
        letter.toUpperCase(),
      )
    : name.replaceAll(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);

const asDeclared = (
  sent: Readonly<Record<string, unknown>>,
  names: readonly string[],
): Record<string, unknown> => {
  const renamed = new Map(
    names
      .filter((name) => PLAIN_NAME.test(name) && !Object.hasOwn(sent, name))
      .map((name) => [otherCasing(name), name]),
  );
  return Object.fromEntries(
    Object.entries(sent).map(([key, value]) => [
      names.includes(key) ? key : (renamed.get(key) ?? key),
      value,
    ]),
  );
};

const asksForNothing = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === false ||
  value === 0 ||
  value === "" ||
  (typeof value === "object" && Object.keys(value).length === 0);

const droppedKeys = (sent: unknown, kept: unknown, path = ""): string[] => {
  if (!Predicate.isObjectOrArray(sent) || !Predicate.isObjectOrArray(kept)) {
    return [];
  }
  const known = new Map(Object.entries(kept));
  return Object.entries(sent).flatMap(([key, value]) =>
    known.has(key)
      ? droppedKeys(value, known.get(key), `${path}${key}.`)
      : [`${path}${key}`],
  );
};

const open = (schema: unknown): unknown => {
  if (Array.isArray(schema)) {
    return schema.map((item) => open(item));
  }
  if (!Predicate.isObject(schema)) {
    return schema;
  }
  return {
    ...Object.fromEntries(
      Object.entries(schema)
        .filter(
          ([key, value]) => key !== "additionalProperties" || value !== false,
        )
        .map(([key, value]) => [key, open(value)]),
    ),
    ...(schema["type"] === "array" && !("items" in schema) && { items: {} }),
    ...(schema["type"] === "object" &&
      !("properties" in schema) && {
        properties: {},
        additionalProperties: open(schema["additionalProperties"] ?? true),
      }),
  };
};

const openObject = (schema: Record<string, unknown>) => ({
  properties: {},
  ...Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => key !== "additionalProperties" && key !== "not")
      .map(([key, value]) => [key, open(value)]),
  ),
});

export const toolInput = <Input extends ToolInput>(
  input: Input,
  unsupported: readonly string[],
  unsupportedEvenFalse: readonly string[] = [],
) => {
  const { "~standard": standard } = Schema.toStandardJSONSchemaV1(
    Schema.toStandardSchemaV1(input),
  );
  const names = [...Object.keys(input.fields), ...unsupported];
  return {
    "~standard": {
      version: standard.version,
      vendor: standard.vendor,
      validate: (sent: unknown) => {
        const named = Predicate.isObject(sent) ? asDeclared(sent, names) : sent;
        return Effect.runPromise(
          Effect.map(
            Effect.promise(() => Promise.resolve(standard.validate(named))),
            (result) => {
              if (result.issues !== undefined) {
                return { issues: result.issues };
              }
              const received: Received<Input["Type"]> = {
                args: result.value,
                ignored: droppedKeys(named, result.value).filter(
                  (key) => !unsupported.includes(key),
                ),
                unsupported: Predicate.isObject(named)
                  ? unsupported.filter(
                      (name) =>
                        !asksForNothing(named[name]) ||
                        (named[name] === false &&
                          unsupportedEvenFalse.includes(name)),
                    )
                  : [],
              };
              return { value: received };
            },
          ),
        );
      },
      jsonSchema: {
        input: (options: { readonly target: string }) =>
          openObject(standard.jsonSchema.input(options)),
        output: (options: { readonly target: string }) =>
          openObject(standard.jsonSchema.output(options)),
      },
    },
  };
};

const MAX_IGNORED_KEYS = 20;
const MAX_KEY_LENGTH = 100;

const shownKeys = (ignored: readonly string[]) =>
  ignored
    .slice(0, MAX_IGNORED_KEYS)
    .map((key) => key.slice(0, MAX_KEY_LENGTH).replaceAll(/\p{Cc}/gu, "?"));

const listed = (ignored: readonly string[]) => {
  const keys = shownKeys(ignored);
  const omitted = ignored.length - keys.length;
  const more = omitted > 0 ? ` (and ${omitted} more)` : "";
  return `${keys.map((key) => JSON.stringify(key)).join(", ")}${more}`;
};

const PROJECT_KEYS: ReadonlySet<string> = new Set(["project_id", "projectId"]);

export const refusedKeys = (
  fields: Fields,
  ignored: readonly string[],
  writes: boolean,
): string | undefined => {
  const misnamed =
    Object.hasOwn(fields, "id") &&
    !Object.hasOwn(fields, "project_id") &&
    ignored.some((key) => PROJECT_KEYS.has(key));
  if (ignored.length === 0 || !(writes || misnamed)) {
    return undefined;
  }
  return `This tool has no input named ${listed(ignored)}, so it did nothing.${
    misnamed ? " Pass the project's ID as id." : ""
  } Correct or leave out what it doesn't take, then call it again.`;
};

export const withIgnoredKeys = (
  result: unknown,
  ignored: readonly string[],
): unknown => {
  if (ignored.length === 0) {
    return result;
  }
  const keys = shownKeys(ignored);
  const notice = `Ignored input keys: ${listed(ignored)}. These keys are not part of the tool's input schema, so the tool did not use them.`;
  if (typeof result === "string") {
    return `${result}\n\n${notice}`;
  }
  return Predicate.isObjectOrArray(result)
    ? {
        ...(Array.isArray(result) ? { results: result } : result),
        _ignoredKeys: keys,
        _ignoredKeysNote: notice,
      }
    : result;
};
