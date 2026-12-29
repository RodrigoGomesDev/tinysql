import type { Span, Value } from './types'

export type BinaryOperator =
  | 'OR' | 'AND'
  | '=' | '<>' | '<' | '<=' | '>' | '>='
  | '+' | '-' | '*' | '/' | '%' | '||'

export type Expr =
  | { kind: 'literal'; value: Value; span: Span }
  | { kind: 'column'; table: string | null; name: string; span: Span }
  | { kind: 'unary'; op: '-' | 'NOT'; operand: Expr; span: Span }
  | { kind: 'binary'; op: BinaryOperator; left: Expr; right: Expr; span: Span }
  | { kind: 'isNull'; operand: Expr; negated: boolean; span: Span }
  | { kind: 'like'; operand: Expr; pattern: Expr; negated: boolean; caseInsensitive: boolean; span: Span }
  | { kind: 'in'; operand: Expr; list: Expr[]; negated: boolean; span: Span }
  | { kind: 'between'; operand: Expr; low: Expr; high: Expr; negated: boolean; span: Span }
  | { kind: 'case'; operand: Expr | null; whens: { when: Expr; then: Expr }[]; else: Expr | null; span: Span }
  | { kind: 'call'; name: string; args: Expr[]; distinct: boolean; star: boolean; span: Span }
  | { kind: 'subquery'; query: SelectStatement; span: Span }
  | { kind: 'exists'; query: SelectStatement; span: Span }
  | { kind: 'inQuery'; operand: Expr; query: SelectStatement; negated: boolean; span: Span }

export type SelectItem =
  | { kind: 'star'; table: string | null; span: Span }
  | { kind: 'expr'; expr: Expr; alias: string | null; span: Span }

export interface CommonTableExpression {
  name: string
  /** Column names from `name (a, b) AS (...)`, or null to keep the query's own. */
  columns: string[] | null
  query: SelectStatement
  span: Span
}

export interface TableRef {
  /** Table or CTE name; empty for a subquery without an alias. */
  name: string
  /** Set for `(SELECT ...) [AS] alias` in FROM. */
  query: SelectStatement | null
  alias: string | null
  span: Span
}

export type JoinType = 'inner' | 'left' | 'cross'

export interface JoinClause {
  type: JoinType
  table: TableRef
  on: Expr | null
  span: Span
}

export interface OrderItem {
  expr: Expr
  desc: boolean
  nullsFirst: boolean | null
}

export interface SelectStatement {
  kind: 'select'
  with: CommonTableExpression[]
  distinct: boolean
  items: SelectItem[]
  from: TableRef | null
  joins: JoinClause[]
  where: Expr | null
  groupBy: Expr[]
  having: Expr | null
  orderBy: OrderItem[]
  limit: number | null
  offset: number | null
  span: Span
}

export interface ExplainStatement {
  kind: 'explain'
  /** `EXPLAIN ANALYZE` runs the query and reports the rows each operator produced. */
  analyze: boolean
  statement: SelectStatement
  span: Span
}

export type Statement = SelectStatement | ExplainStatement
