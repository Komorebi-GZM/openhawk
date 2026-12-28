import { identityOf, lastSeenOf } from "@/client/api/persons";
import { MetaChip, TimeChip } from "@/client/components/Metadata";
import { deviceOf, placeOf } from "@/client/lib/property-text";

export const PersonMetadata = ({
  person,
}: {
  readonly person: {
    readonly uuid: string;
    readonly name: string;
    readonly distinct_ids: readonly string[];
    readonly properties: Readonly<Record<string, unknown>>;
    readonly created_at: string;
    readonly last_seen_at: string | null;
  };
}) => {
  const identity = identityOf(person);
  const place = placeOf(person.properties);
  const device = deviceOf(person.properties);
  return (
    <>
      {identity.anonymous ? <MetaChip>Anonymous</MetaChip> : null}
      {identity.alias === "" ? null : (
        <MetaChip>
          {identity.alias.includes("@") ? null : "Also known as "}
          {identity.alias}
        </MetaChip>
      )}
      <TimeChip label="Last seen" iso={lastSeenOf(person)} />
      {device === "" ? null : <MetaChip>{device}</MetaChip>}
      {place === "" ? null : <MetaChip>{place}</MetaChip>}
      <TimeChip label="First seen" iso={person.created_at} />
    </>
  );
};
