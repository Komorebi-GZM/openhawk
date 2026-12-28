import { Schema } from "effect";

export const Json = Schema.Any.pipe(Schema.decodeTo(Schema.Unknown));
