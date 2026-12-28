import { Context } from "effect";
import type { Digest } from "effect/crypto";
import { HttpApiMiddleware, OpenApi } from "effect/http-api";

import type { DatabaseModules } from "../../db/database.ts";
import type { CurrentUser } from "../http/request-services.ts";
import { AUTHENTICATED_ERRORS, BadRequest } from "./api-error-schemas.ts";
import type { Caller } from "./auth.ts";
import type { Members } from "./members.ts";

export type RequestServices =
  | CurrentUser
  | DatabaseModules
  | Digest.Digest
  | Members;

export class ApiEnvelope extends HttpApiMiddleware.Service<
  ApiEnvelope,
  { provides: RequestServices }
>()("openhawk/ApiEnvelope") {}

export class Interruptible extends Context.Service<Interruptible, true>()(
  "openhawk/Interruptible",
) {}

export const Unlisted = OpenApi.annotations({ exclude: true });

export const InterruptibleUnlisted = Context.add(Unlisted, Interruptible, true);

export class AccessScope extends Context.Service<
  AccessScope,
  string | ((url: URL) => string)
>()("openhawk/AccessScope") {}

export class FurtherScope extends Context.Service<
  FurtherScope,
  (url: URL) => string | undefined
>()("openhawk/FurtherScope") {}

export interface InTimezone {
  readonly projectId: number;
  readonly timezone: string;
}

export class ProjectCaller extends Context.Service<
  ProjectCaller,
  InTimezone & { readonly caller: Caller; readonly url: URL }
>()("openhawk/ProjectCaller") {}

export class ProjectAccess extends HttpApiMiddleware.Service<
  ProjectAccess,
  { provides: ProjectCaller; requires: RequestServices }
>()("openhawk/ProjectAccess", { error: AUTHENTICATED_ERRORS }) {}

export class JsonBody extends HttpApiMiddleware.Service<JsonBody>()(
  "openhawk/JsonBody",
  { error: BadRequest },
) {}
