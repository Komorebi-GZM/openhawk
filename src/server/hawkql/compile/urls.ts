import type { Expr } from "../ast.ts";
import { call, constant } from "./context.ts";
import type { Spec } from "./spec.ts";
import { text } from "./spec.ts";
import type { Lowered } from "./types.ts";
import { lowered, ty } from "./types.ts";

// https://github.com/ClickHouse/ClickHouse/blob/v26.9.59.12-stable/src/Functions/URL/path.h
const PATH =
  "(?s)^(?:[^/]*(?://[^/]*(/[^?#]*)|(/(?:[^/?#][^?#]*)?))(?:[?#].*)?|.*)$";

// https://github.com/ClickHouse/ClickHouse/blob/v26.9.59.12-stable/src/Functions/URL/domain.h#L228-L322
const SCHEME = "^[ -~][a-zA-Z0-9.+-]{0,12}://";
const REFUSED = String.raw`:/?# \t<>%{}|\\^~\[\];=&`;
const HOST = `[^@${REFUSED}]`;
const USER = `[^${REFUSED}]`;
const DOMAIN = `(?s)^(?://)?(?:(?:(?:${USER}*@)?(${HOST}*[.]${HOST}*[^.@${REFUSED}])|${USER}*[.]${USER}*@(${HOST}*[^.@${REFUSED}]))(?:[:/?#].*)?|.*)$`;

const kept = (value: Expr, pattern: string) =>
  call("regexp_replace", value, constant(pattern), constant("$1$2"));

export const urlPath = (url: Expr): Expr => kept(url, PATH);

export const urlDomain = (url: Expr): Expr =>
  kept(call("regexp_replace", url, constant(SCHEME), constant("//")), DOMAIN);

const urlPart = (part: (url: Expr) => Expr): Spec => ({
  min: 1,
  max: 1,
  lower: (args): Lowered => {
    const url = text(args, 0);
    return lowered(part(url.sql), ty("string", url.ty.nullable), args);
  },
});

export const URL_SPECS: Readonly<Record<string, Spec>> = {
  domain: urlPart(urlDomain),
  path: urlPart(urlPath),
};
