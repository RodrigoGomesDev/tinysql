import type { Span } from './types'

export type ErrorKind = 'syntax' | 'semantic' | 'runtime' | 'csv'

/** What the parser found where it expected something else. */
export interface FoundToken {
  /** `end` is the end of the input; `token` is any other token (identifier, number, operator...). */
  foundType: 'end' | 'keyword' | 'string' | 'token'
  found: string
}

/**
 * Parameters of every error the engine can raise, by code. Codes and parameter names are
 * stable, so an application can show its own (for example, translated) message and fall
 * back to `error.message`, which is always English.
 */
export interface ErrorParamsByCode {
  // Lexer (syntax)
  unterminated_block_comment: Record<string, never>
  invalid_number: { text: string }
  unterminated_string: Record<string, never>
  unterminated_quoted_identifier: Record<string, never>
  empty_quoted_identifier: Record<string, never>
  unexpected_character: { char: string }
  // Parser (syntax)
  empty_query: Record<string, never>
  unexpected_after_statement: FoundToken
  expected_alias: FoundToken
  expected_table_name: FoundToken
  expected_nulls_order: FoundToken
  expected_non_negative_integer: FoundToken & { clause: string }
  expected_expression: FoundToken
  expected_column_name: FoundToken & { qualifier: string }
  star_outside_count: { name: string }
  expected_when: FoundToken
  expected_keyword: FoundToken & { expected: string }
  expected_punctuation: FoundToken & { expected: string }
  // Planner (semantic)
  not_grouped: { column: string; clause: string }
  distinct_order_by: Record<string, never>
  /** `suggestion` is a close table name; otherwise `available` lists the tables ('' when none are loaded). */
  unknown_table: { name: string; suggestion?: string; available?: string }
  duplicate_table_name: { name: string }
  unknown_star_qualifier: { name: string }
  star_without_from: Record<string, never>
  order_by_position_out_of_range: { position: number; count: number }
  group_by_position_out_of_range: { position: number; count: number }
  group_by_aggregate: Record<string, never>
  aggregate_not_allowed: { name: string; clause: string }
  nested_aggregate: Record<string, never>
  aggregate_argument_count: { name: string; count: number }
  aggregate_not_numeric: { name: string; expression: string; type: string }
  unknown_function: { name: string; suggestion?: string }
  distinct_outside_aggregate: { name: string }
  /** `max` is omitted when the function takes any number of arguments from `min` up. */
  function_argument_count: { name: string; min: number; max?: number; count: number }
  unknown_qualifier: { name: string; suggestion?: string }
  unknown_table_column: { table: string; name: string; suggestion?: string }
  ambiguous_column: { name: string; options: string }
  unknown_column_no_from: { name: string }
  unknown_column: { name: string; suggestion?: string }
  subquery_column_count: { count: number }
  outer_aggregate: { name: string }
  duplicate_cte: { name: string }
  cte_column_count: { name: string; expected: number; count: number }
  // Execution (runtime)
  scalar_subquery_rows: Record<string, never>
  negate_non_numeric: { value: string }
  operator_not_numeric: { operator: string; value: string }
  function_not_numeric: { name: string; value: string }
  function_not_integer: { name: string; value: number }
  substr_negative_length: Record<string, never>
  aggregate_value_not_numeric: { name: string; value: string }
  // CSV
  csv_unterminated_quote: { line: number }
  csv_unexpected_after_quote: { char: string; line: number }
  csv_empty: Record<string, never>
  csv_field_count: { record: number; fields: number; expected: number }
}

export type ErrorCode = keyof ErrorParamsByCode
export type ErrorParams = Readonly<Record<string, string | number>>

function describeFound({ foundType, found }: FoundToken): string {
  switch (foundType) {
    case 'end':
      return 'end of input'
    case 'keyword':
      return `keyword ${found}`
    case 'string':
      return `string '${found}'`
    default:
      return `'${found}'`
  }
}

const hint = (suggestion: string | undefined) => (suggestion ? `. Did you mean '${suggestion}'?` : '')

/** English message for each code. */
export const ERROR_MESSAGES: { [C in ErrorCode]: (p: ErrorParamsByCode[C]) => string } = {
  unterminated_block_comment: () => 'Unterminated block comment',
  invalid_number: (p) => `Invalid number '${p.text}'`,
  unterminated_string: () => 'Unterminated string literal',
  unterminated_quoted_identifier: () => 'Unterminated quoted identifier',
  empty_quoted_identifier: () => 'Quoted identifier cannot be empty',
  unexpected_character: (p) => `Unexpected character '${p.char}'`,
  empty_query: () => 'Empty query: expected SELECT',
  unexpected_after_statement: (p) => `Unexpected ${describeFound(p)} after end of statement`,
  expected_alias: (p) => `Expected alias after AS but found ${describeFound(p)}`,
  expected_table_name: (p) => `Expected table name but found ${describeFound(p)}`,
  expected_nulls_order: (p) => `Expected FIRST or LAST after NULLS but found ${describeFound(p)}`,
  expected_non_negative_integer: (p) => `${p.clause} expects a non-negative integer but found ${describeFound(p)}`,
  expected_expression: (p) => `Expected an expression but found ${describeFound(p)}`,
  expected_column_name: (p) => `Expected column name after '${p.qualifier}.' but found ${describeFound(p)}`,
  star_outside_count: (p) => `'*' is only allowed in COUNT(*), not ${p.name}()`,
  expected_when: (p) => `Expected WHEN in CASE expression but found ${describeFound(p)}`,
  expected_keyword: (p) => `Expected ${p.expected} but found ${describeFound(p)}`,
  expected_punctuation: (p) => `Expected '${p.expected}' but found ${describeFound(p)}`,
  not_grouped: (p) =>
    `Column '${p.column}' must appear in the GROUP BY clause or be used in an aggregate function (in ${p.clause})`,
  distinct_order_by: () => 'With SELECT DISTINCT, ORDER BY expressions must appear in the select list',
  unknown_table: (p) =>
    `Unknown table '${p.name}'` +
    (p.suggestion ? hint(p.suggestion) : p.available ? `. Available tables: ${p.available}` : '. No tables are loaded'),
  duplicate_table_name: (p) => `Table name '${p.name}' is used more than once in FROM; give it a distinct alias`,
  unknown_star_qualifier: (p) => `Unknown table or alias '${p.name}' in '${p.name}.*'`,
  star_without_from: () => "'SELECT *' requires a FROM clause",
  order_by_position_out_of_range: (p) => `ORDER BY position ${p.position} is not in the select list (1..${p.count})`,
  group_by_position_out_of_range: (p) => `GROUP BY position ${p.position} is not in the select list (1..${p.count})`,
  group_by_aggregate: () => 'Cannot GROUP BY an aggregate expression',
  aggregate_not_allowed: (p) => `Aggregate function ${p.name}() is not allowed in ${p.clause}`,
  nested_aggregate: () => 'Aggregate function calls cannot be nested',
  aggregate_argument_count: (p) => `${p.name}() takes exactly 1 argument but got ${p.count}`,
  aggregate_not_numeric: (p) => `${p.name}() expects a numeric argument but '${p.expression}' is ${p.type}`,
  unknown_function: (p) => `Unknown function ${p.name}()${hint(p.suggestion)}`,
  distinct_outside_aggregate: (p) => `DISTINCT is only allowed inside aggregate functions, not ${p.name}()`,
  function_argument_count: (p) => {
    const expected = p.max === p.min ? `${p.min}` : p.max === undefined ? `at least ${p.min}` : `${p.min} to ${p.max}`
    return `${p.name}() takes ${expected} argument${p.min === 1 && (p.max === 1 || p.max === undefined) ? '' : 's'} but got ${p.count}`
  },
  unknown_qualifier: (p) => `Unknown table or alias '${p.name}'${hint(p.suggestion)}`,
  unknown_table_column: (p) => `Table '${p.table}' has no column '${p.name}'${hint(p.suggestion)}`,
  ambiguous_column: (p) => `Column '${p.name}' is ambiguous; qualify it as one of: ${p.options}`,
  unknown_column_no_from: (p) => `Unknown column '${p.name}' (the query has no FROM clause)`,
  unknown_column: (p) => `Unknown column '${p.name}'${hint(p.suggestion)}`,
  subquery_column_count: (p) => `A subquery used as a value must return 1 column, not ${p.count}`,
  outer_aggregate: (p) => `${p.name}() over only outer-query columns is not supported`,
  duplicate_cte: (p) => `WITH name '${p.name}' is defined more than once`,
  cte_column_count: (p) => `WITH '${p.name}' names ${p.expected} columns but its query returns ${p.count}`,
  scalar_subquery_rows: () => 'Subquery used as a value returned more than one row',
  negate_non_numeric: (p) => `Cannot negate non-numeric value '${p.value}'`,
  operator_not_numeric: (p) => `Operator '${p.operator}' expects numbers but got '${p.value}'`,
  function_not_numeric: (p) => `${p.name}() expects a number but got '${p.value}'`,
  function_not_integer: (p) => `${p.name}() expects an integer but got ${p.value}`,
  substr_negative_length: () => 'SUBSTR() length must not be negative',
  aggregate_value_not_numeric: (p) => `${p.name}() expects numbers but got '${p.value}'`,
  csv_unterminated_quote: (p) => `Unterminated quoted field starting on line ${p.line}`,
  csv_unexpected_after_quote: (p) => `Unexpected character '${p.char}' after closing quote on line ${p.line}`,
  csv_empty: () => 'CSV file is empty: a header row is required',
  csv_field_count: (p) => `Record ${p.record} has ${p.fields} fields but the header has ${p.expected}`,
}

export interface SourcePosition {
  line: number
  column: number
}

export function positionAt(source: string, offset: number): SourcePosition {
  let line = 1
  let lineStart = 0
  const end = Math.min(offset, source.length)
  for (let i = 0; i < end; i++) {
    if (source.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  }
  return { line, column: end - lineStart + 1 }
}

/**
 * Error raised anywhere in the pipeline. When a span is known the error carries
 * the line/column and a two-line excerpt of the query with a caret under the problem.
 */
export class SqlError extends Error {
  readonly kind: ErrorKind
  /** Stable identifier of the error; undefined only for errors created directly with a message. */
  readonly code: ErrorCode | undefined
  /** Values referenced by the message (names, positions, suggestions...), by code. */
  readonly params: ErrorParams
  readonly span: Span | undefined
  readonly line: number | undefined
  readonly column: number | undefined
  readonly excerpt: string | undefined

  constructor(
    kind: ErrorKind,
    message: string,
    span?: Span,
    source?: string,
    detail?: { code: ErrorCode; params: ErrorParams },
  ) {
    super(message)
    this.name = 'SqlError'
    this.kind = kind
    this.code = detail?.code
    this.params = detail?.params ?? {}
    this.span = span
    if (span && source !== undefined) {
      const pos = positionAt(source, span.start)
      this.line = pos.line
      this.column = pos.column
      this.excerpt = buildExcerpt(source, span, pos)
    }
  }

  /** Message prefixed with the location, followed by the caret excerpt when available. */
  format(): string {
    const label = KIND_LABEL[this.kind]
    if (this.line === undefined || this.column === undefined) return `${label}: ${this.message}`
    const head = `${label} at line ${this.line}, column ${this.column}: ${this.message}`
    return this.excerpt ? `${head}\n${this.excerpt}` : head
  }
}

const KIND_LABEL: Record<ErrorKind, string> = {
  syntax: 'Syntax error',
  semantic: 'Error',
  runtime: 'Runtime error',
  csv: 'CSV error',
}

function buildExcerpt(source: string, span: Span, pos: SourcePosition): string {
  const lineStart = source.lastIndexOf('\n', span.start - 1) + 1
  let lineEnd = source.indexOf('\n', span.start)
  if (lineEnd === -1) lineEnd = source.length
  const text = source.slice(lineStart, lineEnd).replace(/\t/g, ' ')
  const width = Math.max(1, Math.min(span.end, lineEnd) - span.start)
  const gutter = `${pos.line} | `
  return `${gutter}${text}\n${' '.repeat(gutter.length + pos.column - 1)}${'^'.repeat(width)}`
}

/** Builds an error from its code, with the English message from `ERROR_MESSAGES`. */
export function sqlError<C extends ErrorCode>(
  kind: ErrorKind,
  code: C,
  params: ErrorParamsByCode[C],
  span?: Span,
  source?: string,
): SqlError {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined)) as ErrorParams
  return new SqlError(kind, ERROR_MESSAGES[code](params), span, source, { code, params: clean })
}
