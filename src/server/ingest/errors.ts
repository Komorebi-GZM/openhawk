import { Data } from "effect";

export class BadRequest extends Data.TaggedError("BadRequest")<{
  readonly message: string;
}> {}

export class PayloadTooLarge extends Data.TaggedError("PayloadTooLarge")<{
  readonly message: string;
}> {}

export class Unauthorized extends Data.TaggedError("Unauthorized")<{
  readonly message: string;
}> {}

export type IngestError = BadRequest | PayloadTooLarge | Unauthorized;
