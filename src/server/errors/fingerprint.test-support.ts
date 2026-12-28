import { exceptionsOf, groupExceptions } from "./fingerprint.ts";

export const groupException = (properties: Readonly<Record<string, unknown>>) =>
  groupExceptions(exceptionsOf(properties), properties);
