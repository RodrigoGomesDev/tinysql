import type {
  BinaryOperator,
  CommonTableExpression,
  Expr,
  JoinClause,
  JoinType,
  OrderItem,
  SelectItem,
  SelectStatement,
  Statement,
  TableRef,
} from './ast'
import { sqlError, type ErrorCode, type ErrorParamsByCode, type FoundToken, type SqlError } from './errors'
import { tokenize, type Token } from './lexer'
import type { Span } from './types'

const COMPARISON_OPS = new Set(['=', '<>', '<', '<=', '>', '>='])

/** Parses a single SQL statement (optionally terminated by `;`). */
export function parse(source: string): Statement {
  return new Parser(source).parseStatement()
}

class Parser {
  private readonly tokens: Token[]
  private readonly source: string
  private pos = 0

  constructor(source: string) {
    this.source = source
    this.tokens = tokenize(source)
  }

  parseStatement(): Statement {
    if (this.peek().type === 'eof') throw this.error('empty_query', {}, this.peek())
    let statement: Statement
    if (this.matchKeyword('EXPLAIN')) {
      const start = this.previous().span.start
      const analyze = this.matchWord('ANALYZE')
      const select = this.parseQuery()
      statement = { kind: 'explain', analyze, statement: select, span: { start, end: select.span.end } }
    } else {
      statement = this.parseQuery()
    }
    this.matchPunct(';')
    const next = this.peek()
    if (next.type !== 'eof') throw this.error('unexpected_after_statement', found(next), next)
    return statement
  }

  // ---- SELECT ---------------------------------------------------------------

  /** A SELECT, optionally preceded by `WITH name [(columns)] AS (query), ...`. */
  private parseQuery(): SelectStatement {
    const start = this.peek().span.start
    if (!this.matchKeyword('WITH')) return this.parseSelect()
    const ctes = this.commaList(() => this.parseCte())
    const select = this.parseSelect()
    return { ...select, with: ctes, span: { start, end: select.span.end } }
  }

  private parseCte(): CommonTableExpression {
    const name = this.expectName()
    let columns: string[] | null = null
    if (this.matchPunct('(')) {
      columns = this.commaList(() => this.expectName().value)
      this.expectPunct(')')
    }
    this.expectKeyword('AS')
    this.expectPunct('(')
    const query = this.parseQuery()
    const close = this.expectPunct(')')
    return { name: name.value, columns, query, span: { start: name.span.start, end: close.span.end } }
  }

  private expectName(): Token {
    const tok = this.peek()
    if (tok.type !== 'identifier') throw this.error('expected_table_name', found(tok), tok)
    return this.advance()
  }

  private startsQuery(tok: Token): boolean {
    return tok.type === 'keyword' && (tok.value === 'SELECT' || tok.value === 'WITH')
  }

  private parseSelect(): SelectStatement {
    const start = this.expectKeyword('SELECT').span.start
    const distinct = this.matchKeyword('DISTINCT')
    const items = this.commaList(() => this.parseSelectItem())

    let from: TableRef | null = null
    const joins: JoinClause[] = []
    if (this.matchKeyword('FROM')) {
      from = this.parseTableRef()
      for (;;) {
        const join = this.parseJoin()
        if (!join) break
        joins.push(join)
      }
    }

    const where = this.matchKeyword('WHERE') ? this.parseExpr() : null

    let groupBy: Expr[] = []
    if (this.matchKeyword('GROUP')) {
      this.expectKeyword('BY')
      groupBy = this.commaList(() => this.parseExpr())
    }

    const having = this.matchKeyword('HAVING') ? this.parseExpr() : null

    let orderBy: OrderItem[] = []
    if (this.matchKeyword('ORDER')) {
      this.expectKeyword('BY')
      orderBy = this.commaList(() => this.parseOrderItem())
    }

    let limit: number | null = null
    let offset: number | null = null
    if (this.matchKeyword('LIMIT')) limit = this.parseNonNegativeInteger('LIMIT')
    if (this.matchKeyword('OFFSET')) offset = this.parseNonNegativeInteger('OFFSET')

    return {
      kind: 'select',
      with: [],
      distinct,
      items,
      from,
      joins,
      where,
      groupBy,
      having,
      orderBy,
      limit,
      offset,
      span: { start, end: this.previous().span.end },
    }
  }

  private parseSelectItem(): SelectItem {
    const tok = this.peek()
    if (tok.type === 'operator' && tok.value === '*') {
      this.advance()
      return { kind: 'star', table: null, span: tok.span }
    }
    if (
      tok.type === 'identifier' &&
      this.peekAt(1).value === '.' &&
      this.peekAt(1).type === 'punctuation' &&
      this.peekAt(2).type === 'operator' &&
      this.peekAt(2).value === '*'
    ) {
      this.pos += 3
      return { kind: 'star', table: tok.value, span: { start: tok.span.start, end: this.previous().span.end } }
    }
    const expr = this.parseExpr()
    const alias = this.parseAlias()
    return { kind: 'expr', expr, alias, span: { start: expr.span.start, end: this.previous().span.end } }
  }

  private parseAlias(): string | null {
    if (this.matchKeyword('AS')) {
      const tok = this.peek()
      if (tok.type !== 'identifier' && tok.type !== 'string') throw this.error('expected_alias', found(tok), tok)
      this.advance()
      return tok.value
    }
    if (this.peek().type === 'identifier') return this.advance().value
    return null
  }

  private parseTableRef(): TableRef {
    const tok = this.peek()
    let query: SelectStatement | null = null
    let name = ''
    if (this.matchPunct('(')) {
      query = this.parseQuery()
      this.expectPunct(')')
    } else {
      name = this.expectName().value
    }
    const alias = this.parseAlias()
    return { name, query, alias, span: { start: tok.span.start, end: this.previous().span.end } }
  }

  private parseJoin(): JoinClause | null {
    const start = this.peek().span.start
    let type: JoinType
    if (this.matchPunct(',')) {
      const table = this.parseTableRef()
      return { type: 'cross', table, on: null, span: { start, end: this.previous().span.end } }
    }
    if (this.matchKeyword('CROSS')) {
      this.expectKeyword('JOIN')
      const table = this.parseTableRef()
      return { type: 'cross', table, on: null, span: { start, end: this.previous().span.end } }
    }
    if (this.matchKeyword('LEFT')) {
      this.matchKeyword('OUTER')
      this.expectKeyword('JOIN')
      type = 'left'
    } else if (this.matchKeyword('INNER')) {
      this.expectKeyword('JOIN')
      type = 'inner'
    } else if (this.matchKeyword('JOIN')) {
      type = 'inner'
    } else {
      return null
    }
    const table = this.parseTableRef()
    this.expectKeyword('ON')
    const on = this.parseExpr()
    return { type, table, on, span: { start, end: this.previous().span.end } }
  }

  private parseOrderItem(): OrderItem {
    const expr = this.parseExpr()
    let desc = false
    if (this.matchKeyword('DESC')) desc = true
    else this.matchKeyword('ASC')
    let nullsFirst: boolean | null = null
    if (this.matchWord('NULLS')) {
      if (this.matchWord('FIRST')) nullsFirst = true
      else if (this.matchWord('LAST')) nullsFirst = false
      else throw this.error('expected_nulls_order', found(this.peek()), this.peek())
    }
    return { expr, desc, nullsFirst }
  }

  private parseNonNegativeInteger(clause: string): number {
    const tok = this.peek()
    if (tok.type !== 'number' || !/^\d+$/.test(tok.value)) {
      throw this.error('expected_non_negative_integer', { clause, ...found(tok) }, tok)
    }
    this.advance()
    return Number(tok.value)
  }

  // ---- Expressions (lowest to highest precedence) ----------------------------

  parseExpr(): Expr {
    return this.parseOr()
  }

  private parseOr(): Expr {
    let left = this.parseAnd()
    while (this.matchKeyword('OR')) {
      const right = this.parseAnd()
      left = binary('OR', left, right)
    }
    return left
  }

  private parseAnd(): Expr {
    let left = this.parseNot()
    while (this.matchKeyword('AND')) {
      const right = this.parseNot()
      left = binary('AND', left, right)
    }
    return left
  }

  private parseNot(): Expr {
    if (this.matchKeyword('NOT')) {
      const start = this.previous().span.start
      const operand = this.parseNot()
      return { kind: 'unary', op: 'NOT', operand, span: { start, end: operand.span.end } }
    }
    return this.parsePredicate()
  }

  private parsePredicate(): Expr {
    const left = this.parseAdditive()
    const start = left.span.start
    const tok = this.peek()

    if (tok.type === 'operator' && COMPARISON_OPS.has(tok.value)) {
      this.advance()
      const right = this.parseAdditive()
      return binary(tok.value as BinaryOperator, left, right)
    }

    if (this.matchKeyword('IS')) {
      const negated = this.matchKeyword('NOT')
      this.expectKeyword('NULL')
      return { kind: 'isNull', operand: left, negated, span: { start, end: this.previous().span.end } }
    }

    const negated = this.peek().type === 'keyword' && this.peek().value === 'NOT' && this.isPredicateKeyword(this.peekAt(1))
    if (negated) this.advance()

    if (this.matchKeyword('LIKE') || this.matchKeyword('ILIKE')) {
      const caseInsensitive = this.previous().value === 'ILIKE'
      const pattern = this.parseAdditive()
      return { kind: 'like', operand: left, pattern, negated, caseInsensitive, span: { start, end: pattern.span.end } }
    }
    if (this.matchKeyword('IN')) {
      this.expectPunct('(')
      if (this.startsQuery(this.peek())) {
        const query = this.parseQuery()
        const close = this.expectPunct(')')
        return { kind: 'inQuery', operand: left, query, negated, span: { start, end: close.span.end } }
      }
      const list = this.commaList(() => this.parseExpr())
      const close = this.expectPunct(')')
      return { kind: 'in', operand: left, list, negated, span: { start, end: close.span.end } }
    }
    if (this.matchKeyword('BETWEEN')) {
      const low = this.parseAdditive()
      this.expectKeyword('AND')
      const high = this.parseAdditive()
      return { kind: 'between', operand: left, low, high, negated, span: { start, end: high.span.end } }
    }
    return left
  }

  private isPredicateKeyword(tok: Token): boolean {
    return tok.type === 'keyword' && ['LIKE', 'ILIKE', 'IN', 'BETWEEN'].includes(tok.value)
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative()
    for (;;) {
      const tok = this.peek()
      if (tok.type !== 'operator' || !['+', '-', '||'].includes(tok.value)) return left
      this.advance()
      left = binary(tok.value as BinaryOperator, left, this.parseMultiplicative())
    }
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary()
    for (;;) {
      const tok = this.peek()
      if (tok.type !== 'operator' || !['*', '/', '%'].includes(tok.value)) return left
      this.advance()
      left = binary(tok.value as BinaryOperator, left, this.parseUnary())
    }
  }

  private parseUnary(): Expr {
    const tok = this.peek()
    if (tok.type === 'operator' && (tok.value === '-' || tok.value === '+')) {
      this.advance()
      const operand = this.parseUnary()
      if (tok.value === '+') return operand
      return { kind: 'unary', op: '-', operand, span: { start: tok.span.start, end: operand.span.end } }
    }
    return this.parsePrimary()
  }

  private parsePrimary(): Expr {
    const tok = this.peek()
    switch (tok.type) {
      case 'number':
        this.advance()
        return { kind: 'literal', value: Number(tok.value), span: tok.span }
      case 'string':
        this.advance()
        return { kind: 'literal', value: tok.value, span: tok.span }
      case 'keyword':
        if (tok.value === 'NULL' || tok.value === 'TRUE' || tok.value === 'FALSE') {
          this.advance()
          const value = tok.value === 'NULL' ? null : tok.value === 'TRUE'
          return { kind: 'literal', value, span: tok.span }
        }
        if (tok.value === 'CASE') return this.parseCase()
        if (tok.value === 'EXISTS') {
          this.advance()
          this.expectPunct('(')
          const query = this.parseQuery()
          const close = this.expectPunct(')')
          return { kind: 'exists', query, span: { start: tok.span.start, end: close.span.end } }
        }
        break
      case 'identifier':
        return this.parseIdentifierExpr()
      case 'punctuation':
        if (tok.value === '(') {
          this.advance()
          if (this.startsQuery(this.peek())) {
            const query = this.parseQuery()
            const close = this.expectPunct(')')
            return { kind: 'subquery', query, span: { start: tok.span.start, end: close.span.end } }
          }
          const inner = this.parseExpr()
          const close = this.expectPunct(')')
          return { ...inner, span: { start: tok.span.start, end: close.span.end } }
        }
        break
      default:
        break
    }
    throw this.error('expected_expression', found(tok), tok)
  }

  private parseIdentifierExpr(): Expr {
    const first = this.advance()
    if (this.peek().type === 'punctuation' && this.peek().value === '(') {
      return this.parseCall(first)
    }
    if (this.matchPunct('.')) {
      const second = this.peek()
      if (second.type !== 'identifier') throw this.error('expected_column_name', { qualifier: first.value, ...found(second) }, second)
      this.advance()
      return { kind: 'column', table: first.value, name: second.value, span: { start: first.span.start, end: second.span.end } }
    }
    return { kind: 'column', table: null, name: first.value, span: first.span }
  }

  private parseCall(nameTok: Token): Expr {
    this.expectPunct('(')
    const name = nameTok.value.toUpperCase()
    let distinct = false
    let star = false
    let args: Expr[] = []
    const tok = this.peek()
    if (tok.type === 'operator' && tok.value === '*') {
      if (name !== 'COUNT') throw this.error('star_outside_count', { name }, tok)
      this.advance()
      star = true
    } else if (!(tok.type === 'punctuation' && tok.value === ')')) {
      distinct = this.matchKeyword('DISTINCT')
      args = this.commaList(() => this.parseExpr())
    }
    const close = this.expectPunct(')')
    return { kind: 'call', name, args, distinct, star, span: { start: nameTok.span.start, end: close.span.end } }
  }

  private parseCase(): Expr {
    const start = this.advance().span.start
    let operand: Expr | null = null
    const next = this.peek()
    if (next.type === 'keyword' && next.value === 'END') throw this.error('expected_when', found(next), next)
    if (!(next.type === 'keyword' && next.value === 'WHEN')) operand = this.parseExpr()
    const whens: { when: Expr; then: Expr }[] = []
    while (this.matchKeyword('WHEN')) {
      const when = this.parseExpr()
      this.expectKeyword('THEN')
      const then = this.parseExpr()
      whens.push({ when, then })
    }
    if (whens.length === 0) throw this.error('expected_when', found(this.peek()), this.peek())
    const elseExpr = this.matchKeyword('ELSE') ? this.parseExpr() : null
    const end = this.expectKeyword('END').span.end
    return { kind: 'case', operand, whens, else: elseExpr, span: { start, end } }
  }

  // ---- Token helpers --------------------------------------------------------

  private commaList<T>(parseItem: () => T): T[] {
    const items = [parseItem()]
    while (this.matchPunct(',')) items.push(parseItem())
    return items
  }

  private peek(): Token {
    return this.peekAt(0)
  }

  private peekAt(offset: number): Token {
    const index = Math.min(this.pos + offset, this.tokens.length - 1)
    return this.tokens[index] as Token
  }

  private previous(): Token {
    return this.tokens[Math.max(0, this.pos - 1)] as Token
  }

  private advance(): Token {
    const tok = this.peek()
    if (tok.type !== 'eof') this.pos++
    return tok
  }

  private matchKeyword(keyword: string): boolean {
    const tok = this.peek()
    if (tok.type === 'keyword' && tok.value === keyword) {
      this.pos++
      return true
    }
    return false
  }

  /** Matches a contextual word (e.g. FIRST in NULLS FIRST) that is not a reserved keyword. */
  private matchWord(word: string): boolean {
    const tok = this.peek()
    if (tok.type === 'identifier' && tok.value.toUpperCase() === word) {
      this.pos++
      return true
    }
    return false
  }

  private matchPunct(value: string): boolean {
    const tok = this.peek()
    if (tok.type === 'punctuation' && tok.value === value) {
      this.pos++
      return true
    }
    return false
  }

  private expectKeyword(keyword: string): Token {
    const tok = this.peek()
    if (!this.matchKeyword(keyword)) throw this.error('expected_keyword', { expected: keyword, ...found(tok) }, tok)
    return tok
  }

  private expectPunct(value: string): Token {
    const tok = this.peek()
    if (!this.matchPunct(value)) throw this.error('expected_punctuation', { expected: value, ...found(tok) }, tok)
    return tok
  }

  private error<C extends ErrorCode>(code: C, params: ErrorParamsByCode[C], tok: Token): SqlError {
    const span: Span = tok.type === 'eof' ? { start: tok.span.start, end: tok.span.start + 1 } : tok.span
    return sqlError('syntax', code, params, span, this.source)
  }
}

function binary(op: BinaryOperator, left: Expr, right: Expr): Expr {
  return { kind: 'binary', op, left, right, span: { start: left.span.start, end: right.span.end } }
}

function found(tok: Token): FoundToken {
  const foundType = tok.type === 'eof' ? 'end' : tok.type === 'keyword' || tok.type === 'string' ? tok.type : 'token'
  return { foundType, found: tok.type === 'eof' ? '' : tok.value }
}
