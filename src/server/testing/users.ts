import type { EveryAppUser } from "@every-app/sdk/server";

import type { Member, Role } from "../api/members.ts";

export const ORG_ID = "org_test";

export const signedIn = (id: string, role: Role = "owner"): EveryAppUser => ({
  id,
  email: `${id}@example.com`,
  orgId: ORG_ID,
  orgRole: role,
  orgName: "Acme",
  channel: "web",
  actor: { sub: id },
  scopes: [],
  jti: `jti-${id}`,
});

export const listed = (id: string, role: Role = "owner"): Member => ({
  id,
  email: `${id}@example.com`,
  name: `Name ${id}`,
  role,
});
