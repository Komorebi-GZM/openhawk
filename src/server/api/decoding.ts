import { Effect, Record, Schema, SchemaIssue } from "effect";

import { invalidInput } from "./errors.ts";

const formatted = SchemaIssue.makeFormatterStandardSchemaV1();

const firstProblem = ({ issue }: Schema.SchemaError) => {
  const [first] = formatted(issue).issues;
  return {
    message: first?.message ?? "Invalid input.",
    name: first?.path?.[0],
  };
};

export const saying =
  (message: string) =>
  <Shape extends Schema.Constraint>(schema: Shape) =>
    Schema.catchDecoding<Shape>(() =>
      Effect.fail(new SchemaIssue.InvalidValue({ message })),
    )(schema);

export const Text = Schema.optionalKey(Schema.String);

export const JsonFormat = Schema.optionalKey(
  Schema.Literal("json").annotate({
    message: "Only the JSON format is supported; OpenHawk has no CSV export.",
  }),
);

export const textWhere = (check: (value: string) => Schema.FilterOutput) =>
  Schema.optionalKey(Schema.String.check(Schema.makeFilter(check)));

export const refusing = <Names extends string>(
  names: readonly Names[],
  ignored: readonly string[],
  message: (name: Names) => string,
) =>
  Record.fromIterableWith(names, (name) => [
    name,
    textWhere((value) => ignored.includes(value.trim()) || message(name)),
  ]);

export const bodyDecoder = <Shape extends Schema.ConstraintDecoder<unknown>>(
  schema: Shape,
) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (body: unknown) =>
    Effect.mapError(decode(body), (error) =>
      invalidInput(firstProblem(error).message),
    );
};

export const queryDecoder = <Shape extends Schema.ConstraintDecoder<unknown>>(
  schema: Shape,
) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (query: unknown) =>
    Effect.mapError(decode(query), (error) => {
      const { message, name } = firstProblem(error);
      return invalidInput(message, typeof name === "string" ? name : undefined);
    });
};
