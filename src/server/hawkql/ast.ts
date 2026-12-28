import type { Position } from "./errors.ts";

export type Expr =
  | Constant
  | Field
  | Placeholder
  | Star
  | Call
  | Binary
  | Logical
  | Not
  | Negate
  | IsNull
  | Between
  | InList
  | Case
  | Cast
  | Interval
  | Index
  | ArrayLiteral
  | TupleLiteral
  | Subquery
  | Alias
  | ColumnRef
  | Hidden;

export type ConstantValue = string | number | bigint | boolean | null;

export interface Constant {
  readonly kind: "constant";
  readonly value: ConstantValue;
  readonly position?: Position;
}

export interface Field {
  readonly kind: "field";
  readonly stored?: true;
  readonly chain: readonly string[];
  readonly position?: Position;
}

interface Placeholder {
  readonly kind: "placeholder";
  readonly chain: readonly string[];
  readonly position?: Position;
}

interface Star {
  readonly kind: "star";
  readonly table?: string;
  readonly position?: Position;
}

export type BinaryOp =
  | "="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "||"
  | "like"
  | "not like"
  | "ilike"
  | "not ilike"
  | "=~"
  | "!~"
  | "=~*"
  | "!~*"
  | "is distinct from"
  | "is not distinct from";

export interface Binary {
  readonly kind: "binary";
  readonly op: BinaryOp;
  readonly left: Expr;
  readonly right: Expr;
  readonly position?: Position;
}

interface Logical {
  readonly kind: "logical";
  readonly op: "and" | "or";
  readonly called?: true;
  readonly exprs: readonly Expr[];
}

interface Not {
  readonly kind: "not";
  readonly expr: Expr;
}

interface Negate {
  readonly kind: "negate";
  readonly expr: Expr;
}

interface IsNull {
  readonly kind: "isNull";
  readonly expr: Expr;
  readonly negated: boolean;
}

export interface Between {
  readonly kind: "between";
  readonly expr: Expr;
  readonly low: Expr;
  readonly high: Expr;
  readonly negated: boolean;
}

export interface InList {
  readonly kind: "in";
  readonly expr: Expr;
  readonly list: readonly Expr[] | SelectQuery;
  readonly written?: "array" | "tuple";
  readonly negated: boolean;
}

export interface Case {
  readonly kind: "case";
  readonly subject?: Expr;
  readonly whens: readonly {
    readonly condition: Expr;
    readonly result: Expr;
  }[];
  readonly otherwise?: Expr;
}

export interface Cast {
  readonly kind: "cast";
  readonly expr: Expr;
  readonly type: string;
  readonly tryCast: boolean;
  readonly canFail?: true;
  readonly position?: Position;
}

export type IntervalUnit =
  | "second"
  | "minute"
  | "hour"
  | "day"
  | "week"
  | "month"
  | "quarter"
  | "year";

export interface Interval {
  readonly kind: "interval";
  readonly value: Expr;
  readonly unit: IntervalUnit;
}

export interface Index {
  readonly kind: "index";
  readonly expr: Expr;
  readonly index: Expr;
}

interface ArrayLiteral {
  readonly kind: "array";
  readonly items: readonly Expr[];
}

interface TupleLiteral {
  readonly kind: "tuple";
  readonly items: readonly Expr[];
}

interface Subquery {
  readonly kind: "subquery";
  readonly query: SelectQuery;
}

export interface Alias {
  readonly kind: "alias";
  readonly expr: Expr;
  readonly alias: string;
  readonly position?: Position;
}

export interface WindowFrameBound {
  readonly kind:
    | "unboundedPreceding"
    | "unboundedFollowing"
    | "currentRow"
    | "preceding"
    | "following";
  readonly offset?: Expr;
}

export interface WindowSpec {
  readonly partitionBy: readonly Expr[];
  readonly orderBy: readonly OrderExpr[];
  readonly frame?: {
    readonly unit: "rows" | "range";
    readonly start: WindowFrameBound;
    readonly end?: WindowFrameBound;
  };
}

export interface Call {
  readonly kind: "call";
  readonly name: string;
  readonly args: readonly Expr[];
  readonly params?: readonly Expr[];
  readonly distinct: boolean;
  readonly orderBy?: readonly OrderExpr[];
  readonly filter?: Expr;
  readonly over?: WindowSpec;
  readonly position?: Position;
}

export interface OrderExpr {
  readonly expr: Expr;
  readonly direction: "asc" | "desc";
  readonly nulls?: "first" | "last";
}

export interface Limit {
  readonly count?: Expr;
  readonly offset?: Expr;
}

export interface LimitBy {
  readonly limit: Limit;
  readonly keys: readonly Expr[];
}

export interface TableRef {
  readonly kind: "table";
  readonly chain: readonly string[];
  readonly alias?: string;
  readonly position?: Position;
  readonly lazyFor?: string;
  readonly stored?: true;
}

interface SubqueryRelation {
  readonly kind: "subqueryRelation";
  readonly query: SelectQuery;
  readonly alias?: string;
}

export type JoinKind = "inner" | "left" | "cross";

export interface Join {
  readonly kind: "join";
  readonly join: JoinKind;
  readonly left: Relation;
  readonly right: Relation;
  readonly on?: Expr;
}

interface CteRef {
  readonly kind: "cteRef";
  readonly name: string;
  readonly alias: string;
}

export type Relation =
  | TableRef
  | SubqueryRelation
  | Join
  | ScopedRelation
  | CteRef;

export interface Cte {
  readonly name: string;
  readonly query: SelectQuery;
  readonly position?: Position;
}

export type GroupBy =
  | { readonly kind: "exprs"; readonly exprs: readonly Expr[] }
  | {
      readonly kind: "groupingSets";
      readonly sets: readonly (readonly Expr[])[];
    };

export interface Select {
  readonly kind: "select";
  readonly ctes: readonly Cte[];
  readonly distinct: boolean;
  readonly columns: readonly Expr[];
  readonly from?: Relation;
  readonly where?: Expr;
  readonly groupBy?: GroupBy;
  readonly having?: Expr;
  readonly qualify?: Expr;
  readonly orderBy: readonly OrderExpr[];
  readonly limitBy?: LimitBy;
  readonly limit?: Limit;
  readonly position?: Position;
}

export interface UnionAll {
  readonly kind: "unionAll";
  readonly ctes: readonly Cte[];
  readonly selects: readonly SelectQuery[];
  readonly orderBy: readonly OrderExpr[];
  readonly limit?: Limit;
}

export type SelectQuery = Select | UnionAll;

export interface ColumnRef {
  readonly kind: "columnRef";
  readonly relation?: string;
  readonly name: string;
}

interface Hidden {
  readonly kind: "hidden";
  readonly name: string;
  readonly expr: Expr;
}

export interface ScopedRelation {
  readonly kind: "scoped";
  readonly projectId: number;
  readonly alias: string;
  readonly scope: typeof SCOPE;
  readonly source?: string;
}

export const SCOPE: unique symbol = Symbol("hawkql.scope");
