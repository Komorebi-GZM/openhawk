export type ThemePreference = "system" | "light" | "dark";

const THEME_COOKIE_NAME = "everyapp-theme";

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

export function readThemeCookie(cookie: string): ThemePreference | null {
  const match = new RegExp(
    `(?:^|;\\s*)${THEME_COOKIE_NAME}=(system|light|dark)(?:;|$)`,
  ).exec(cookie);
  const value = match?.[1];
  return value === "system" || value === "light" || value === "dark"
    ? value
    : null;
}

export function themeCookieDomain(
  pageHostname: string,
  gatewayHostname: string | null | undefined,
): string | null {
  if (!gatewayHostname) return null;
  const page = pageHostname.toLowerCase().replace(/\.$/, "");
  const gateway = gatewayHostname.toLowerCase().replace(/\.$/, "");
  if (page === gateway || page.endsWith(`.${gateway}`)) return gateway;
  return null;
}

export function themeCookieString(
  themePreference: ThemePreference,
  domain: string,
  secure: boolean,
): string {
  return [
    `${THEME_COOKIE_NAME}=${themePreference}`,
    ...(domain.includes(".") ? [`Domain=${domain}`] : []),
    "Path=/",
    `Max-Age=${ONE_YEAR_SECONDS}`,
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

export function writeThemeCookie(
  themePreference: ThemePreference,
  gatewayHostname: string | null | undefined,
): boolean {
  if (typeof document === "undefined") return false;
  const domain = themeCookieDomain(location.hostname, gatewayHostname);
  if (!domain) return false;
  document.cookie = themeCookieString(
    themePreference,
    domain,
    location.protocol === "https:",
  );
  return true;
}

export const readThemeCookieScript = `var m = /(?:^|;\\s*)${THEME_COOKIE_NAME}=(system|light|dark)(?:;|$)/.exec(document.cookie); var p = m ? m[1] : null;`;
