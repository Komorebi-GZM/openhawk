import { ConfigurationError, gatewayUrl } from "@every-app/sdk/server";
import {
  createMiddleware,
  createServerFn,
  getGlobalStartContext,
} from "@tanstack/react-start";
import { env } from "cloudflare:workers";

const signedInMiddleware = createMiddleware({ type: "function" }).server(
  ({ next }) => {
    const user = getGlobalStartContext()?.user ?? null;
    if (user === null) {
      throw Response.json(
        {
          error: "unauthenticated",
          message: "this request does not have an authenticated user",
        },
        { status: 401 },
      );
    }
    return next({ context: { user } });
  },
);

export const getGatewayUrl = createServerFn()
  .middleware([signedInMiddleware])
  .handler(() => {
    try {
      return { gatewayUrl: new URL(gatewayUrl(env)).origin };
    } catch (error) {
      if (!(error instanceof ConfigurationError)) throw error;
      return { gatewayUrl: null };
    }
  });
