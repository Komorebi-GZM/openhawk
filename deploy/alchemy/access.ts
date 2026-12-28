import * as Cloudflare from "@alchemy.run/cloudflare";
import { listOrganizationsForAccount } from "@distilled.cloud/cloudflare/zero-trust";
import { Effect } from "effect";

import manifest from "../../everyapp.config.ts";
import { MCP_PATH } from "../../src/server/standalone/mcp-path.ts";
import type { InstallSettings } from "./settings.ts";

const OAUTH_DISCOVERY = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-authorization-server",
];

const CLIENT_REDIRECTS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback",
];

const publicPaths = [
  ...new Set(
    manifest.public.map(({ path }) => path.replace(/(?<=.)\/(?:\*\*)?$/u, "")),
  ),
];

export const teamDomain = Effect.gen(function* () {
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
  const { authDomain } = yield* listOrganizationsForAccount({ accountId });
  return `https://${authDomain}`;
}).pipe(Effect.orDie);

export const accessGate = Effect.fn("accessGate")(function* accessGate({
  name,
  hostname,
  emails,
}: InstallSettings) {
  const publicUris = publicPaths.map((path) => `${hostname}${path}`);
  const [domain] = publicUris;
  yield* Cloudflare.Access.Application("PublicPaths", {
    type: "self_hosted",
    name: `${name} public paths`,
    ...(domain === undefined ? {} : { domain }),
    destinations: publicUris.map((uri) => ({ type: "public" as const, uri })),
    appLauncherVisible: false,
    policies: [{ decision: "bypass", include: ["everyone"] }],
  });
  const policies = [
    {
      decision: "allow" as const,
      include: emails.map((email) => ({ email })),
    },
  ];
  const members = yield* Cloudflare.Access.Application("Members", {
    type: "self_hosted",
    name,
    domain: hostname,
    appLauncherVisible: false,
    sessionDuration: "8h",
    sameSiteCookieAttribute: "lax",
    httpOnlyCookieAttribute: true,
    policies,
  });
  const agents = yield* Cloudflare.Access.Application("Agents", {
    type: "self_hosted",
    name: `${name} agent tools`,
    domain: `${hostname}${MCP_PATH}`,
    destinations: [MCP_PATH, ...OAUTH_DISCOVERY].map((path) => ({
      type: "public" as const,
      uri: `${hostname}${path}`,
    })),
    appLauncherVisible: false,
    sameSiteCookieAttribute: "strict",
    httpOnlyCookieAttribute: true,
    pathCookieAttribute: true,
    policies,
    oauthConfiguration: {
      enabled: true,
      grant: { accessTokenLifetime: "15m", sessionDuration: "168h" },
      dynamicClientRegistration: {
        enabled: true,
        allowAnyOnLocalhost: true,
        allowAnyOnLoopback: true,
        allowedUris: CLIENT_REDIRECTS,
      },
    },
  });
  return { audience: members.aud, mcpAudience: agents.aud };
});
