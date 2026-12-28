import { Data, Effect, Option, Predicate, Result } from "effect";
import { loadModule, parseSync } from "libpg-query";

const MAX_QUERY_LENGTH = 1_000_000;

export class ParserUnavailable extends Data.TaggedError("ParserUnavailable")<{
  readonly cause: unknown;
}> {}

let loading: Promise<void> | undefined;

interface ParserLoaderAcceptingCompiledModules {
  load(options?: { readonly wasm?: WebAssembly.Module }): Promise<void>;
}
const loader: ParserLoaderAcceptingCompiledModules = { load: loadModule };

const loadOnce = (compiledModule: Option.Option<WebAssembly.Module>) => {
  loading ??= loader
    .load(
      Option.match(compiledModule, {
        onNone: () => ({}),
        onSome: (wasm) => ({ wasm }),
      }),
    )
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  return loading;
};

export const loadParser = (
  compiledModule: Option.Option<WebAssembly.Module> = Option.none(),
): Effect.Effect<void, ParserUnavailable> =>
  Effect.tryPromise({
    try: () => loadOnce(compiledModule),
    catch: (cause) => new ParserUnavailable({ cause }),
  });

const TABLE_SAMPLE_METHODS: ReadonlySet<string> = new Set([
  "bernoulli",
  "system",
]);

type Node = Readonly<Record<string, unknown>>;

const field = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? value[key] : undefined;

const stringField = (node: Node, key: string): string | undefined => {
  const value = node[key];
  return typeof value === "string" ? value : undefined;
};

const stringListItems = (value: unknown): readonly string[] =>
  Array.isArray(value)
    ? value.flatMap((item: unknown) => {
        const sval = field(field(item, "String"), "sval");
        return typeof sval === "string" ? [sval] : [];
      })
    : [];

const parsedStatements = (text: string): readonly unknown[] =>
  (parseSync(text).stmts ?? []).map((item: unknown) => field(item, "stmt"));

class Rejected extends Data.TaggedError("Rejected")<{
  readonly message: string;
}> {}

const reject = (reason: string): never => {
  throw new Rejected({ message: reason });
};

const inPgCatalog = (names: readonly string[]): boolean =>
  names.length === 1 || (names.length === 2 && names[0] === "pg_catalog");

export interface QueryPolicy {
  readonly tables: readonly string[];
  readonly schema: string | undefined;
  readonly functionAllowed: (names: readonly string[]) => boolean;
  readonly reservedCtes: ReadonlySet<string>;
}

const checkRangeVar = (
  policy: QueryPolicy,
  node: Node,
  scope: ReadonlySet<string>,
) => {
  const relname = stringField(node, "relname") ?? "";
  const schema = stringField(node, "schemaname");
  if (stringField(node, "catalogname") !== undefined) {
    reject(`Only the project's tables can be read, not ${relname}.`);
  }
  const visible =
    schema === undefined
      ? policy.tables.includes(relname) || scope.has(relname)
      : schema === policy.schema && policy.tables.includes(relname);
  if (!visible) {
    reject(
      `Only the project's tables can be read (${policy.tables.join(", ")}), not ${schema === undefined ? "" : `${schema}.`}${relname}.`,
    );
  }
};

const checkFunction = (policy: QueryPolicy, node: Node) => {
  const names = stringListItems(node["funcname"]);
  if (!policy.functionAllowed(names)) {
    reject(`The function ${names.join(".")} isn't allowed.`);
  }
};

const checkNamedInPgCatalog = (node: Node, key: string, what: string) => {
  const names = stringListItems(node[key]);
  if (names.length > 0 && !inPgCatalog(names)) {
    reject(`Only pg_catalog's ${what} can be used, not ${names.join(".")}.`);
  }
};

const checkTableSample = (node: Node) => {
  const method = stringListItems(node["method"]);
  if (method.length !== 1 || !TABLE_SAMPLE_METHODS.has(method[0] ?? "")) {
    reject(`The table sample method ${method.join(".")} isn't allowed.`);
  }
};

const checkNode = (policy: QueryPolicy, key: string, node: Node) => {
  if (key === "FuncCall") {
    checkFunction(policy, node);
  }
  if (key === "A_Expr") {
    checkNamedInPgCatalog(node, "name", "operators");
  }
  if (key === "TypeName" || key === "typeName") {
    checkNamedInPgCatalog(node, "names", "types");
  }
  if (key === "RangeTableSample") {
    checkTableSample(node);
  }
};

const SELECT_AND_SET_OPERATION_SIDE_KEYS: ReadonlySet<string> = new Set([
  "SelectStmt",
  "larg",
  "rarg",
]);

interface Visit {
  readonly value: unknown;
  readonly scope: ReadonlySet<string>;
}

const commonTableExpressions = (withClause: unknown) => {
  const ctes = field(withClause, "ctes");
  return Array.isArray(ctes)
    ? ctes.map((cte: unknown) => {
        const inner = field(cte, "CommonTableExpr");
        const name = field(inner, "ctename");
        return {
          name: typeof name === "string" ? name : "",
          query: field(inner, "ctequery"),
        };
      })
    : [];
};

const selectVisitsWithPostgresCteScoping = (
  policy: QueryPolicy,
  select: Node,
  scope: ReadonlySet<string>,
): readonly Visit[] => {
  const { withClause, ...rest } = select;
  if (!Predicate.isObject(withClause)) {
    return [{ value: rest, scope }];
  }
  const ctes = commonTableExpressions(withClause);
  for (const cte of ctes) {
    if (policy.reservedCtes.has(cte.name.toLowerCase())) {
      reject(`A CTE can't be named ${cte.name}.`);
    }
  }
  const everyCte = new Set([...scope, ...ctes.map((cte) => cte.name)]);
  const recursive = withClause["recursive"] === true;
  const cteVisits = ctes.map((cte, index) => ({
    value: cte.query,
    scope: recursive
      ? everyCte
      : new Set([
          ...scope,
          ...ctes.slice(0, index).map((before) => before.name),
        ]),
  }));
  return [...cteVisits, { value: rest, scope: everyCte }];
};

const checkField = (
  policy: QueryPolicy,
  key: string,
  child: unknown,
  scope: ReadonlySet<string>,
): readonly Visit[] => {
  if (key === "intoClause") {
    reject("SELECT INTO isn't allowed.");
  }
  if (key === "lockingClause") {
    reject("Locking clauses (FOR UPDATE, FOR SHARE) aren't allowed.");
  }
  if (
    SELECT_AND_SET_OPERATION_SIDE_KEYS.has(key) &&
    Predicate.isObject(child)
  ) {
    return selectVisitsWithPostgresCteScoping(policy, child, scope);
  }
  if (key.endsWith("Stmt")) {
    reject("Only a SELECT can be run.");
  }
  if (key === "RangeVar" && Predicate.isObject(child)) {
    checkRangeVar(policy, child, scope);
  }
  if (Predicate.isObject(child)) {
    checkNode(policy, key, child);
  }
  return [{ value: child, scope }];
};

const walk = (
  policy: QueryPolicy,
  value: unknown,
  scope: ReadonlySet<string>,
): void => {
  if (Array.isArray(value)) {
    for (const item of value) {
      walk(policy, item, scope);
    }
    return;
  }
  if (!Predicate.isObject(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    for (const visit of checkField(policy, key, child, scope)) {
      walk(policy, visit.value, visit.scope);
    }
  }
};

export const checkQueryWith = (
  policy: QueryPolicy,
  text: string,
): string | undefined => {
  if (text.trim() === "") {
    return "The query is empty.";
  }
  if (text.length > MAX_QUERY_LENGTH) {
    return `The query is longer than ${MAX_QUERY_LENGTH} characters.`;
  }
  const parsed = Result.try(() => parsedStatements(text));
  if (Result.isFailure(parsed)) {
    const error = parsed.failure;
    return `Syntax error: ${error instanceof Error ? error.message : "unknown"}`;
  }
  const stmts = parsed.success;
  if (stmts.length !== 1) {
    return "Exactly one statement can be run.";
  }
  const stmt = stmts.at(0);
  if (!Predicate.isObject(stmt) || !Predicate.isObject(stmt["SelectStmt"])) {
    return "Only a SELECT can be run.";
  }
  try {
    walk(policy, stmt, new Set());
  } catch (error: unknown) {
    if (error instanceof Rejected) {
      return error.message;
    }
    throw error;
  }
  return undefined;
};

export const parsedSelect = (text: string): Node | undefined => {
  const select = field(parsedStatements(text).at(0), "SelectStmt");
  return Predicate.isObject(select) ? select : undefined;
};
