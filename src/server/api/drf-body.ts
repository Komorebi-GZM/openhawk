import { Effect, Predicate, Schema, Struct } from "effect";
import type { HttpServerRequest } from "effect/http";

import { bodyText } from "./body-text.ts";
import type { Check } from "./drf.ts";
import { fieldError, notADictionary } from "./drf.ts";
import { ApiError, invalidInput } from "./errors.ts";

export interface Field<Shape extends Schema.Top = Schema.Top> {
  readonly schema: Shape;
  readonly check: Check;
}

export const field = <Shape extends Schema.Top>(
  schema: Shape,
  check: Check,
): Field<Shape> => ({ schema, check });

interface SchemaOf extends Struct.Lambda {
  <Shape extends Schema.Top>(self: { readonly schema: Shape }): Shape;
  readonly "~lambda.out": this["~lambda.in"] extends {
    readonly schema: infer Shape extends Schema.Top;
  }
    ? Shape
    : never;
}

interface CheckOf extends Struct.Lambda {
  (self: Field): Check;
  readonly "~lambda.out": Check;
}

export const schemaOf = Struct.lambda<SchemaOf>((each) => each.schema);

export const checkOf = Struct.lambda<CheckOf>((each) => each.check);

export const optionalStruct = <Fields extends Schema.Struct.Fields>(
  fields: Fields,
) => Schema.Struct(fields).mapFields(Struct.map(Schema.optionalKey));

interface BodyErrors {
  readonly unreadable: () => ApiError;
  readonly unparsable: () => ApiError;
  readonly nullBody: () => ApiError;
}

const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown),
);

const objectBody =
  (errors: BodyErrors) => (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* readObject() {
      const raw = yield* bodyText(request, errors.unreadable);
      if (raw.trim() === "") {
        return {};
      }
      const parsed = yield* decodeJson(raw).pipe(
        Effect.mapError(() => errors.unparsable()),
      );
      if (parsed === null) {
        return yield* errors.nullBody();
      }
      return Predicate.isObject(parsed)
        ? parsed
        : yield* notADictionary("non_field_errors", parsed);
    });

const parseError = (type: string) => () =>
  new ApiError({
    status: 400,
    type,
    code: "parse_error",
    detail: "JSON parse error.",
  });

export const jsonObject = objectBody({
  unreadable: () => invalidInput("JSON parse error."),
  unparsable: parseError("validation_error"),
  nullBody: () => notADictionary("non_field_errors", null),
});

export const issueBody = objectBody({
  unreadable: parseError("invalid_request"),
  unparsable: parseError("invalid_request"),
  nullBody: () => fieldError("non_field_errors", "null", "No data provided"),
});
