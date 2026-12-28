import { Schema } from "effect";

export const ACCOUNT = "a".repeat(32);

const Body = Schema.Record(Schema.String, Schema.Unknown);
const Named = Schema.Struct({ name: Schema.String });

const answered = (result: unknown) =>
  Response.json({ success: true, errors: [], messages: [], result });

const tooManyRows = () =>
  Response.json(
    {
      success: false,
      errors: [
        {
          message:
            "Force deletion is limited to 25000 catalog metadata rows; found 45415",
        },
      ],
      result: null,
    },
    { status: 409 },
  );

const missing = (code: number) =>
  Response.json(
    { success: false, errors: [{ code, message: "missing" }], result: null },
    { status: 404 },
  );

const refused = () =>
  Response.json(
    {
      success: false,
      errors: [{ message: "Quota exceeded" }],
      result: null,
    },
    { status: 422 },
  );

const PATH =
  /^\/(?<kind>d1\/database|r2\/buckets|r2-catalog|tokens|[^/]+\/v1\/[^/]+|[^/]+\/[^/]+)(?:\/(?<name>[^/]+)(?<rest>.*))?$/u;

export const fakeCloudflare = () => {
  const things = new Map<string, Readonly<Record<string, unknown>>>();
  const files = new Map<string, readonly string[]>();
  const refusing = new Set<string>();
  const catalogs = new Set<string>();
  const fullTables = new Map<string, string>();
  let made = 0;

  const add = (kind: string, name: string, more: object = {}) => {
    made += 1;
    const id = kind === "r2/buckets" ? name : `id-${made}`;
    const thing = {
      type: "self_hosted",
      domains: [],
      rules: [],
      enabled: false,
      http: { enabled: false, authentication: false },
      worker_binding: { enabled: true },
      ...more,
      id,
      uuid: id,
      aud: id,
      name,
      value: `secret-${id}`,
      status: "active",
    };
    things.set(`${kind}/${id}`, thing);
    return thing;
  };

  const answerCatalog = (bucket: string, rest: string) => {
    if (!things.has(`r2/buckets/${bucket}`)) {
      return missing(40_406);
    }
    if (rest === "/enable") {
      catalogs.add(bucket);
    }
    if (rest === "/namespaces") {
      return answered({ namespaces: [["openhawk"]] });
    }
    if (rest === "/namespaces/openhawk/tables") {
      const table = fullTables.get(bucket);
      return answered({
        identifiers:
          table === undefined ? [] : [{ namespace: ["openhawk"], name: table }],
      });
    }
    if (rest === "/delete" && fullTables.has(bucket)) {
      return tooManyRows();
    }
    if (rest === "/disable" || rest === "/delete") {
      catalogs.delete(bucket);
    }
    return catalogs.has(bucket) || rest !== ""
      ? answered({
          id: bucket,
          name: `${ACCOUNT}_${bucket}`,
          bucket,
          status: "active",
          catalog_uri: `https://catalog.example.com/${bucket}`,
        })
      : missing(40_401);
  };

  const dropTable = (request: Request, path: string) => {
    for (const [bucket, table] of fullTables) {
      const itsPath = `/${bucket}/v1/${bucket}/namespaces/openhawk/tables/${table}`;
      if (request.method === "DELETE" && path === itsPath) {
        fullTables.delete(bucket);
        return new Response(null, { status: 204 });
      }
    }
    return new Response(null, { status: 404 });
  };

  const answer = async (request: Request) => {
    const url = new URL(request.url);
    if (url.hostname === "catalog.example.com") {
      return dropTable(request, url.pathname);
    }
    const path = url.pathname.replace(`/client/v4/accounts/${ACCOUNT}`, "");
    if (path === "/access/organizations") {
      return answered({ auth_domain: "owner.example.com", name: "owner" });
    }
    const { kind = "", name = "", rest = "" } = PATH.exec(path)?.groups ?? {};
    const key = `${kind}/${name}`;
    if (request.method === "POST" && refusing.has(kind)) {
      return refused();
    }
    if (kind === "r2-catalog") {
      return answerCatalog(name, rest);
    }
    if (name === "" && request.method === "POST") {
      const body = await Schema.decodeUnknownPromise(Body)(
        await request.json(),
      );
      const named = await Schema.decodeUnknownPromise(Named)(body);
      return answered(add(kind, named.name, body));
    }
    if (name === "") {
      return answered(
        Number(url.searchParams.get("page") ?? 1) === 1
          ? [...things].flatMap(([each, thing]) =>
              each.startsWith(`${kind}/`) ? [thing] : [],
            )
          : [],
      );
    }
    const thing = things.get(key);
    if (thing === undefined) {
      return missing(kind === "r2/buckets" ? 10_006 : 7404);
    }
    if (rest === "/objects") {
      const found = files.get(name) ?? [];
      if (request.method === "DELETE") {
        files.delete(name);
      }
      return answered(found.map((each) => ({ key: each })));
    }
    if (rest === "/query") {
      return answered([{ results: [] }]);
    }
    if (rest === "" && request.method === "DELETE") {
      things.delete(key);
    }
    return answered(thing);
  };

  const rename = (kind: string, from: string, name: string) => {
    for (const [key, thing] of things) {
      if (key.startsWith(`${kind}/`) && thing["name"] === from) {
        things.set(key, { ...thing, name });
      }
    }
  };

  return { add, answer, files, fullTables, refusing, rename, things };
};
