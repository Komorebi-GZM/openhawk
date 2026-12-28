import { sessionIdOf } from "../../shared/session-ids.ts";
import { cleanText } from "../lib/clean-text.ts";
import { asJsonRecord } from "../lib/json.ts";
import { withElementsChain } from "./elements-chain.ts";

const OS_NAME_ALIAS_OF_OS = "$os_name";

const MOBILE_APP_PROPERTIES = [
  "$app_build",
  "$app_name",
  "$app_namespace",
  "$app_version",
];

const WEB_PROPERTIES = [
  "$browser",
  "$browser_version",
  "$device_type",
  "$current_url",
  "$pathname",
  "$os",
  OS_NAME_ALIAS_OF_OS,
  "$os_version",
  "$referring_domain",
  "$referrer",
  "$screen_height",
  "$screen_width",
  "$viewport_height",
  "$viewport_width",
  "$raw_user_agent",
];

const CAMPAIGN_PROPERTIES = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_name",
  "utm_term",
  "gclid",
  "gad_source",
  "gclsrc",
  "dclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "msclkid",
  "twclid",
  "li_fat_id",
  "mc_cid",
  "igshid",
  "ttclid",
  "rdt_cid",
  "irclid",
  "_kx",
  "epik",
  "qclid",
  "sccid",
  "oppref",
  "bfcid",
];

const EVENT_TO_PERSON = [
  ...MOBILE_APP_PROPERTIES,
  ...WEB_PROPERTIES,
  ...CAMPAIGN_PROPERTIES,
];

const initialKey = (key: string): string => `$initial_${key.replace("$", "")}`;

const NOT_NORMALIZED = new Set(["$snapshot", "$performance_event"]);

const withOsAlias = (
  properties: Record<string, unknown>,
): Record<string, unknown> =>
  properties["$is_server"] !== true &&
  properties["$os_name"] !== undefined &&
  !Object.hasOwn(properties, "$os")
    ? { ...properties, $os: properties["$os_name"] }
    : properties;

const liftPersonProperties = (
  properties: Record<string, unknown>,
): Record<string, unknown> => {
  const fromServer = properties["$is_server"] === true;
  const present = EVENT_TO_PERSON.filter(
    (key) =>
      Object.hasOwn(properties, key) &&
      !(fromServer && (key === "$os" || key === "$os_version")),
  );
  if (present.length === 0) {
    return properties;
  }
  const set = asJsonRecord(properties["$set"]);
  const setOnce = asJsonRecord(properties["$set_once"]);
  for (const key of present) {
    const value = properties[key];
    if (!Object.hasOwn(set, key)) {
      set[key] = value;
    }
    if (value !== null && value !== undefined) {
      const initial = initialKey(key);
      if (!Object.hasOwn(setOnce, initial)) {
        setOnce[initial] = value;
      }
    }
  }
  const osName = properties["$os_name"];
  if (osName !== undefined && !fromServer) {
    if (osName !== null && !Object.hasOwn(setOnce, "$initial_os")) {
      setOnce["$initial_os"] = osName;
    }
    delete set["$os_name"];
    delete setOnce["$initial_os_name"];
  }
  return { ...properties, $set: set, $set_once: setOnce };
};

const withoutPersonOps = (
  event: string,
  properties: Record<string, unknown>,
): Record<string, unknown> => {
  if (
    properties["$process_person_profile"] !== false &&
    event !== "$groupidentify"
  ) {
    return properties;
  }
  const {
    $set: _set,
    $set_once: _setOnce,
    $unset: _unset,
    ...rest
  } = properties;
  return rest;
};

export const MERGED_ID_KEYS: ReadonlyMap<unknown, string> = new Map([
  ["$identify", "$anon_distinct_id"],
  ["$create_alias", "alias"],
  ["$merge_dangerously", "alias"],
]);

const withSessionId = (properties: Record<string, unknown>) => {
  const { $session_id: sent } = properties;
  return typeof sent === "string"
    ? { ...properties, $session_id: sessionIdOf(sent) }
    : properties;
};

export const normalizeEventProperties = (
  event: string,
  sent: Record<string, unknown>,
): Record<string, unknown> => {
  const properties = withSessionId(sent);
  const key = MERGED_ID_KEYS.get(event);
  const linked =
    key !== undefined && typeof properties[key] === "string"
      ? { ...properties, [key]: cleanText(properties[key]) }
      : properties;
  return withoutPersonOps(
    event,
    NOT_NORMALIZED.has(event)
      ? linked
      : withElementsChain(liftPersonProperties(withOsAlias(linked))),
  );
};
