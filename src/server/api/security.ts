import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api";

export const KEY_SCHEME = "PersonalAPIKeyAuth";

export class PersonalApiKey extends HttpApiMiddleware.Service<PersonalApiKey>()(
  "openhawk/PersonalApiKey",
  {
    security: { [KEY_SCHEME]: HttpApiSecurity.bearer },
  },
) {}
