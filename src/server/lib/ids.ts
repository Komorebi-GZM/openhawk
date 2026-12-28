import { Schema } from "effect";
import { SecureRandom } from "effect/crypto";

export const matches = (schema: Schema.Constraint) => {
  const is = Schema.is(schema);
  return (value: string): boolean => is(value);
};

export const isUuid = matches(Schema.String.check(Schema.isGUID()));

export const isProjectIdText = matches(
  Schema.String.check(Schema.isPattern(/^\d{1,15}$/u)),
);

export const isDigits = matches(
  Schema.String.check(Schema.isPattern(/^\d+$/u)),
);

export const newUuid = SecureRandom.SecureRandom.use((random) =>
  random.uuidV4(),
);

const HEX_UUID = /^[0-9a-f]{32}$/u;

export const parseUuid = (text: string): string | undefined => {
  const hex = text
    .toLowerCase()
    .replace(/^urn:uuid:/u, "")
    .replace(/^\{(?<inner>.*)\}$/u, "$<inner>")
    .replaceAll("-", "");
  return HEX_UUID.test(hex)
    ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    : undefined;
};
