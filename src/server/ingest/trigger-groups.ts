import { isJsonRecord } from "../lib/json.ts";

type JsonObject = Readonly<Record<string, unknown>>;

const flagForSdk = (flag: unknown): unknown => {
  if (
    !isJsonRecord(flag) ||
    typeof flag["key"] !== "string" ||
    flag["key"] === ""
  ) {
    return flag;
  }
  const { key, variant } = flag;
  return variant === undefined || variant === null
    ? key
    : { flag: key, variant };
};

const readable = (group: unknown): readonly JsonObject[] => {
  if (!isJsonRecord(group) || !isJsonRecord(group["conditions"])) {
    return [];
  }
  const { events, ...conditions } = group["conditions"];
  if (events !== undefined && events !== null && !Array.isArray(events)) {
    return [];
  }
  return [
    {
      ...group,
      conditions: {
        ...conditions,
        ...(events === undefined
          ? {}
          : {
              events:
                events?.map((event: unknown) =>
                  typeof event === "string" ? { name: event } : event,
                ) ?? null,
            }),
        ...(Object.hasOwn(conditions, "flag")
          ? { flag: flagForSdk(conditions["flag"]) }
          : {}),
      },
    },
  ];
};

export const triggerGroupsForSdk = (
  stored: unknown,
): readonly JsonObject[] | "unreadable" | undefined => {
  if (
    stored === undefined ||
    stored === null ||
    (isJsonRecord(stored) && Object.keys(stored).length === 0)
  ) {
    return undefined;
  }
  const groups = isJsonRecord(stored) ? (stored["groups"] ?? []) : null;
  if (!Array.isArray(groups)) {
    return "unreadable";
  }
  const kept = groups.flatMap((group) => readable(group));
  return groups.length > 0 && kept.length === 0 ? "unreadable" : kept;
};
