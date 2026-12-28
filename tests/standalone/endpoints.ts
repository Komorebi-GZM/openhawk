import { OPENHAWK_PORT } from "../endpoints.ts";

export const ACCESS_STAND_IN_PORT = 8804;
export const ACCESS_TEAM_DOMAIN = `http://127.0.0.1:${String(ACCESS_STAND_IN_PORT)}`;
export const ACCESS_AUD = "a".repeat(64);
export const ACCESS_MCP_AUD = "c".repeat(64);
export const OWNER = "owner@example.com";
export const ADMIN = "admin@example.com";
export const OUTSIDER = "outsider@example.com";

export const ACCESS_SETTINGS = {
  ACCESS_TEAM_DOMAIN,
  ACCESS_AUD,
  ACCESS_MCP_AUD,
  ACCESS_ALLOWED_EMAILS: `${OWNER}, ${ADMIN.toUpperCase()}`,
};

export const EVERYAPP_MODE_HOST = "everyapp.localhost";
export const EVERYAPP_MODE_URL = `http://${EVERYAPP_MODE_HOST}:${String(OPENHAWK_PORT)}`;
