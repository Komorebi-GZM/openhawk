export type RequestHeaders = Readonly<Record<string, string | undefined>>;

const MOBILE_AND_DESKTOP_SDKS = [
  "posthog-android",
  "posthog-ios",
  "posthog-react-native",
  "posthog-flutter",
  "posthog-unity",
];

const WILDCARD = "_wildcard_";

const hostOf = (url: string): string | undefined => {
  const host = URL.parse(url.replaceAll("*", WILDCARD))?.hostname;
  return host === undefined || host === ""
    ? undefined
    : host.replaceAll(WILDCARD, "*");
};

const withoutWww = (host: string) => host.replace(/^www\./u, "");

const matches = (pattern: string, host: string): boolean => {
  const [start = "", ...between] = pattern.split("*");
  const end = between.pop() ?? "";
  if (!host.startsWith(start) || !host.endsWith(end)) {
    return false;
  }
  let at = start.length;
  for (const part of between) {
    const found = host.indexOf(part, at);
    if (found === -1) {
      return false;
    }
    at = found + part.length;
  }
  return at <= host.length - end.length;
};

const allows = (permitted: string, host: string): boolean => {
  const hosts = [host, withoutWww(host)];
  if (permitted.startsWith("*.")) {
    return hosts.some((each) => each.endsWith(permitted.slice(1)));
  }
  if (permitted.includes("*")) {
    return hosts.some((each) => matches(permitted, each));
  }
  return withoutWww(permitted) === withoutWww(host);
};

export const mayRecordHere = (
  domains: unknown,
  headers: RequestHeaders,
): boolean => {
  const listed = (Array.isArray(domains) ? domains : []).filter(
    (domain): domain is string => typeof domain === "string",
  );
  if (listed.length === 0) {
    return true;
  }
  const userAgent = headers["user-agent"] ?? "";
  if (MOBILE_AND_DESKTOP_SDKS.some((sdk) => userAgent.includes(sdk))) {
    return true;
  }
  const permitted = listed.flatMap((domain) => hostOf(domain) ?? []);
  return [headers["origin"], headers["referer"]]
    .flatMap((url) => (url === undefined ? [] : (hostOf(url) ?? [])))
    .some((host) => permitted.some((domain) => allows(domain, host)));
};
