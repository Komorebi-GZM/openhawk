import { Effect, Predicate, Schema } from "effect";

import { Uuid } from "./api-schemas.ts";
import type { Check } from "./drf.ts";
import { choice, fieldError, pythonText, text, typeName } from "./drf.ts";
import type { ApiError } from "./errors.ts";

const PIN_KINDS = ["custom_property", "relationship", "account_field"] as const;

const Pin = Schema.Struct({
  kind: Schema.Literals(PIN_KINDS),
  id: Schema.String.check(Schema.isMaxLength(64)),
});

export const Pins = Schema.Array(Pin);

export const RolePins = Schema.Array(
  Schema.Struct({ role_id: Uuid, pinned_properties: Pins }),
);

interface Detail {
  readonly code: string;
  readonly detail: string;
}

type Errors = readonly (readonly [string, Entry])[];

type Entry =
  | { readonly kind: "details"; readonly details: readonly Detail[] }
  | { readonly kind: "items"; readonly items: readonly Errors[] }
  | { readonly kind: "nested"; readonly errors: Errors };

const details = (...list: readonly Detail[]): Entry => ({
  kind: "details",
  details: list,
});

const detailOf = (error: ApiError): Detail => ({
  code: error.code === "invalid_input" ? "invalid" : error.code,
  detail: error.detail,
});

const repr = (errors: Errors, codes: boolean): string => {
  const entry = (value: Entry): string => {
    if (value.kind === "nested") {
      return repr(value.errors, codes);
    }
    if (value.kind === "items") {
      return `[${value.items.map((item) => repr(item, codes)).join(", ")}]`;
    }
    const shown = value.details.map((each) =>
      codes
        ? pythonText(each.code, true)
        : `ErrorDetail(string=${pythonText(each.detail, true)}, code=${pythonText(each.code, true)})`,
    );
    return `[${shown.join(", ")}]`;
  };
  return `{${errors.map(([key, value]) => `${pythonText(key, true)}: ${entry(value)}`).join(", ")}}`;
};

const required = details({
  code: "required",
  detail: "This field is required.",
});

const failure = (effect: Effect.Effect<unknown, ApiError>) =>
  Effect.match(effect, {
    onFailure: (error) => ({
      ok: false as const,
      entry: details(detailOf(error)),
    }),
    onSuccess: (value) => ({ ok: true as const, value }),
  });

interface Item {
  readonly errors: Errors;
  readonly value: Readonly<Record<string, unknown>>;
}

type FieldCheck = (
  value: unknown,
  partial: boolean,
) => Effect.Effect<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly entry: Entry }
>;

const item =
  (fields: Readonly<Record<string, FieldCheck>>) =>
  (value: unknown, partial: boolean) =>
    Effect.gen(function* checkItem() {
      if (!Predicate.isObject(value) || Array.isArray(value)) {
        const errors: Errors = [
          [
            "non_field_errors",
            details({
              code: "invalid",
              detail: `Invalid data. Expected a dictionary, but got ${typeName(value)}.`,
            }),
          ],
        ];
        return { errors, value: {} } satisfies Item;
      }
      const errors: (readonly [string, Entry])[] = [];
      const checked: Record<string, unknown> = {};
      for (const [name, check] of Object.entries(fields)) {
        if (!Object.hasOwn(value, name)) {
          if (!partial) {
            errors.push([name, required]);
          }
          continue;
        }
        const result = yield* check(value[name], partial);
        if (result.ok) {
          checked[name] = result.value;
        } else {
          errors.push([name, result.entry]);
        }
      }
      return { errors, value: checked } satisfies Item;
    });

const notAList = (value: unknown): Errors => [
  [
    "non_field_errors",
    details({
      code: "not_a_list",
      detail: `Expected a list of items but got type "${typeName(value)}".`,
    }),
  ],
];

const many =
  (check: (value: unknown, partial: boolean) => Effect.Effect<Item>) =>
  (value: unknown, partial: boolean) =>
    Effect.gen(function* checkMany() {
      if (!Array.isArray(value)) {
        return { kind: "not_a_list" as const };
      }
      const given: readonly unknown[] = value;
      const items: Item[] = [];
      for (const each of given) {
        items.push(yield* check(each, partial));
      }
      return { kind: "items" as const, items };
    });

const asField =
  (check: Check): FieldCheck =>
  (value) =>
    failure(check("", value));

const pinItem = item({
  kind: asField(choice(PIN_KINDS)),
  id: asField(text({ max: 64 })),
});

const pinList = many(pinItem);

const pinsField: FieldCheck = (value, partial) =>
  value === null
    ? Effect.succeed({
        ok: false,
        entry: details({ code: "null", detail: "This field may not be null." }),
      })
    : Effect.map(pinList(value, partial), (result) => {
        if (result.kind === "not_a_list") {
          return {
            ok: false,
            entry: { kind: "nested", errors: notAList(value) },
          };
        }
        return result.items.some((each) => each.errors.length > 0)
          ? {
              ok: false,
              entry: {
                kind: "items",
                items: result.items.map((each) => each.errors),
              },
            }
          : { ok: true, value: result.items.map((each) => each.value) };
      });

const UUID_TEXT = /^[\da-f]{32}$/iu;

const canonicalUuid = (value: string): string | undefined => {
  const hex = value
    .replaceAll("urn:", "")
    .replaceAll("uuid:", "")
    .replaceAll(/^\{+|\}+$/gu, "")
    .replaceAll("-", "");
  if (!UUID_TEXT.test(hex)) {
    return undefined;
  }
  const lower = hex.toLowerCase();
  return [
    lower.slice(0, 8),
    lower.slice(8, 12),
    lower.slice(12, 16),
    lower.slice(16, 20),
    lower.slice(20),
  ].join("-");
};

const roleId: FieldCheck = (value) =>
  Effect.succeed(
    typeof value === "string" && canonicalUuid(value) !== undefined
      ? { ok: true, value: canonicalUuid(value) }
      : {
          ok: false,
          entry: details(
            value === null
              ? { code: "null", detail: "This field may not be null." }
              : { code: "invalid", detail: "Must be a valid UUID." },
          ),
        },
  );

const roleList = many(item({ role_id: roleId, pinned_properties: pinsField }));

const rolesField: FieldCheck = (value, partial) =>
  value === null
    ? pinsField(value, partial)
    : Effect.map(roleList(value, partial), (result) => {
        if (result.kind === "not_a_list") {
          return {
            ok: false,
            entry: { kind: "nested", errors: notAList(value) },
          };
        }
        return result.items.some((each) => each.errors.length > 0)
          ? {
              ok: false,
              entry: {
                kind: "items",
                items: result.items.map((each) => each.errors),
              },
            }
          : { ok: true, value: result.items.map((each) => each.value) };
      });

const PIN_FIELDS = {
  default_pinned_properties: pinsField,
  role_default_pinned_properties: rolesField,
} as const;

type PinField = keyof typeof PIN_FIELDS;

const isPinField = (name: string): name is PinField =>
  Object.hasOwn(PIN_FIELDS, name);

export const pinsPartial =
  (name: PinField): Check =>
  (attr, value) =>
    Effect.flatMap(PIN_FIELDS[name](value, true), (result) => {
      if (result.ok) {
        return Effect.succeed(result.value);
      }
      const { entry } = result;
      if (entry.kind === "details") {
        const [first] = entry.details;
        return Effect.fail(
          fieldError(attr, first?.code ?? "invalid", first?.detail ?? ""),
        );
      }
      if (entry.kind === "nested") {
        const [[key, nested] = ["", entry]] = entry.errors;
        const [first] = nested.kind === "details" ? nested.details : [];
        return Effect.fail(
          fieldError(
            `${attr}__${key}`,
            first?.code ?? "invalid",
            first?.detail ?? "",
          ),
        );
      }
      const head = entry.items[0] ?? [];
      return Effect.fail(fieldError(attr, repr(head, true), repr(head, false)));
    });

const formatted = (messages: readonly string[]) => messages.join(". ");

export const pinsFull = (
  attr: string,
  given: Readonly<Record<string, unknown>>,
) =>
  Effect.gen(function* fullCheck() {
    const messages: string[] = [];
    for (const name of Object.keys(PIN_FIELDS).filter((key) =>
      isPinField(key),
    )) {
      if (Object.hasOwn(given, name)) {
        const result = yield* PIN_FIELDS[name](given[name], false);
        if (!result.ok && result.entry.kind === "items") {
          messages.push(
            ...result.entry.items.map(
              (errors) => `${name}: ${repr(errors, false)}`,
            ),
          );
        }
      }
    }
    return messages.length > 0
      ? yield* fieldError(attr, "invalid", formatted(messages))
      : undefined;
  });

const MAX_PINS = 50;

const ACCOUNT_FIELDS = new Set([
  "name",
  "external_id",
  "created_at",
  "updated_at",
  "churned_at",
  "ignored_at",
  "stripe_customer_id",
  "hubspot_deal_id",
  "billing_id",
  "sfdc_id",
  "zendesk_id",
]);

interface PinValue {
  readonly kind: string;
  readonly id: string;
}

const pinProblems = (pins: readonly PinValue[]): readonly string[] => {
  if (pins.length > MAX_PINS) {
    return [`Pin at most ${MAX_PINS} account properties.`];
  }
  const normalized = pins.map(({ kind, id }) => ({
    kind,
    id: kind === "account_field" ? id : (canonicalUuid(id) ?? id),
    uuid: kind !== "account_field" && canonicalUuid(id) !== undefined,
  }));
  const first = new Map<string, number>();
  const problems: string[] = [];
  for (const [index, pin] of normalized.entries()) {
    const key = `${pin.kind} ${pin.id}`;
    const seen = first.get(key);
    if (seen === undefined) {
      first.set(key, index);
    } else {
      problems.push(`Item ${index + 1} duplicates item ${seen + 1}.`);
    }
  }
  for (const [index, pin] of normalized.entries()) {
    const number = index + 1;
    if (pin.kind === "account_field") {
      if (!ACCOUNT_FIELDS.has(pin.id)) {
        problems.push(
          `Item ${number} is not an account field that can be pinned.`,
        );
      }
    } else if (pin.uuid) {
      problems.push(
        pin.kind === "custom_property"
          ? `Item ${number} custom property was not found in this project.`
          : `Item ${number} relationship was not found in this project.`,
      );
    } else {
      problems.push(`Item ${number} must reference a definition by UUID.`);
    }
  }
  return problems;
};

const listOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

const pinValues = (value: unknown): readonly PinValue[] =>
  listOf(value).map((pin) =>
    Predicate.isObject(pin)
      ? { kind: String(pin["kind"]), id: String(pin["id"]) }
      : { kind: "", id: "" },
  );

const roleProblems = (value: unknown): readonly string[] => {
  const ids = listOf(value).map((role) =>
    Predicate.isObject(role) ? String(role["role_id"]) : "",
  );
  if (new Set(ids).size !== ids.length) {
    return ["Each role can appear only once."];
  }
  return ids.length > 0
    ? [`Roles not found in this organization: ${ids.join(", ")}.`]
    : [];
};

export const pinReferences = (checked: Readonly<Record<string, unknown>>) => {
  const messages = [
    ...pinProblems(pinValues(checked["default_pinned_properties"])).map(
      (problem) => `default_pinned_properties: ${problem}`,
    ),
    ...roleProblems(checked["role_default_pinned_properties"]).map(
      (problem) => `role_default_pinned_properties: ${problem}`,
    ),
  ];
  return messages.length > 0
    ? Effect.fail(
        fieldError("non_field_errors", "invalid", formatted(messages)),
      )
    : Effect.void;
};
