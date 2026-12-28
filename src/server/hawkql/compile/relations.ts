import type { Relation, SelectQuery, TableRef } from "../ast.ts";
import { SCOPE } from "../ast.ts";
import type { CompileState, CteInfo, RelationInfo, Scope } from "./context.ts";
import { fail, fresh } from "./context.ts";
import { attachSessions } from "./lazy-session.ts";
import type { Lowering } from "./lower-expr.ts";
import { lowerExpr } from "./lower-expr.ts";
import { eventsColumns, RESERVED_NAMES } from "./schema.ts";
import { lowerSessions } from "./sessions.ts";
import type { Sorted } from "./sorted.ts";

export interface LoweredQuery {
  readonly query: SelectQuery;
  readonly columns: RelationInfo["columns"];
  readonly sorted: Sorted;
}

export type QueryLowerer = (
  query: SelectQuery,
  parent: Scope | undefined,
  ctes: ReadonlyMap<string, CteInfo>,
  hidden: boolean,
) => LoweredQuery;

export interface LoweredFrom {
  readonly relation: Relation;
  readonly infos: readonly RelationInfo[];
}

const KNOWN_TABLES: ReadonlySet<string> = new Set([
  "persons",
  "groups",
  "person_distinct_ids",
  "cohort_people",
]);

const named = (
  state: CompileState,
  { chain, alias, stored }: TableRef,
  ctes: ReadonlyMap<string, CteInfo>,
): LoweredFrom => {
  const name = chain.join(".");
  const internal = fresh(state, "t");
  const cte = chain.length === 1 ? ctes.get(name) : undefined;
  if (cte !== undefined) {
    return {
      relation: { kind: "cteRef", name: cte.internal, alias: internal },
      infos: [
        {
          name: alias ?? name,
          alias: internal,
          columns: cte.columns,
          nullFill: false,
          sorted: { ...cte.sorted, source: cte.internal },
        },
      ],
    };
  }
  if (name === "events") {
    state.physical.add("project_id");
    return {
      relation: {
        kind: "scoped",
        projectId: state.env.projectId,
        alias: internal,
        scope: SCOPE,
      },
      infos: [
        {
          name: alias ?? name,
          alias: internal,
          columns: [],
          events: eventsColumns(state.env.layout),
          nullFill: false,
          ...(stored === true ? { stored } : {}),
        },
      ],
    };
  }
  if (KNOWN_TABLES.has(name)) {
    return fail(
      "unsupported_table",
      `The ${name} table isn't available in HawkQL yet; query events.`,
    );
  }
  return fail("unknown_table", `Unknown table ${name}.`);
};

const withNullFill = (infos: readonly RelationInfo[]): RelationInfo[] =>
  infos.map((info) => ({ ...info, nullFill: true }));

export const lowerFrom = (
  state: CompileState,
  relation: Relation,
  scope: Scope,
  lowerQuery: QueryLowerer,
  subquery: Lowering["subquery"],
): LoweredFrom => {
  const written = "alias" in relation ? relation.alias : undefined;
  if (written !== undefined && RESERVED_NAMES.has(written.toLowerCase())) {
    return fail("reserved_alias", `${written} is reserved.`);
  }
  switch (relation.kind) {
    case "table": {
      const [only, ...more] = relation.chain;
      if (only === "sessions" && more.length === 0 && !scope.ctes.has(only)) {
        return lowerSessions(state, relation, lowerQuery);
      }
      return named(state, relation, scope.ctes);
    }
    case "subqueryRelation": {
      const inner = lowerQuery(relation.query, scope, scope.ctes, true);
      const alias = fresh(state, "t");
      return {
        relation: { kind: "subqueryRelation", query: inner.query, alias },
        infos: [
          {
            name: relation.alias ?? "",
            alias,
            columns: inner.columns,
            nullFill: false,
            sorted: { ...inner.sorted, source: alias },
          },
        ],
      };
    }
    case "join": {
      const left = lowerFrom(state, relation.left, scope, lowerQuery, subquery);
      const right = lowerFrom(
        state,
        relation.right,
        scope,
        lowerQuery,
        subquery,
      );
      const infos = [
        ...left.infos,
        ...(relation.join === "left" ? withNullFill(right.infos) : right.infos),
      ];
      const names = infos
        .map((info) => info.name)
        .filter((name) => name !== "");
      const duplicate = names.find(
        (name, index) => names.indexOf(name) !== index,
      );
      if (duplicate !== undefined) {
        return fail(
          "duplicate_table",
          `${duplicate} appears twice in FROM; give each one its own alias.`,
        );
      }
      if (relation.on === undefined) {
        return {
          relation: { ...relation, left: left.relation, right: right.relation },
          infos,
        };
      }
      const joinScope: Scope = {
        ...scope,
        relations:
          relation.right.kind === "table" &&
          relation.right.lazyFor !== undefined
            ? [...left.infos, ...right.infos]
            : attachSessions([...left.infos, ...right.infos]),
        aliases: new Map(),
      };
      const on = lowerExpr(
        { state, scope: joinScope, subquery, joinConstraint: true },
        relation.on,
      );
      if (on.aggregate || on.window) {
        return fail("syntax_error", "JOIN ON can't use aggregates or windows.");
      }
      if (on.ty.base !== "boolean" && on.ty.base !== "null") {
        return fail("type_mismatch", "JOIN ON needs a condition.");
      }
      return {
        relation: {
          ...relation,
          left: left.relation,
          right: right.relation,
          on: on.sql,
        },
        infos,
      };
    }
    case "scoped":
    case "cteRef":
    default: {
      return fail("syntax_error", "Unexpected relation.");
    }
  }
};
