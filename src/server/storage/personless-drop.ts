import { Option, Schema } from "effect";

export const PERSONLESS_DROPPED_EVENTS: ReadonlySet<string> = new Set([
  "$identify",
  "$create_alias",
  "$merge_dangerously",
  "$groupidentify",
]);

const decodePersonless = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({ $process_person_profile: Schema.Literal(false) }),
  ),
);

export const rowDroppedWhenPersonless = (
  event: string,
  propertiesJson: string,
): boolean =>
  PERSONLESS_DROPPED_EVENTS.has(event) &&
  propertiesJson.includes('"$process_person_profile"') &&
  Option.isSome(decodePersonless(propertiesJson));
