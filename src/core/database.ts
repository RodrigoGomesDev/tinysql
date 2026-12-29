import { csvToTable, tableNameFromFile, type CsvParseOptions } from './csv'
import { SqlError } from './errors'
import { execute } from './executor'
import { describePlan, formatPlan, type ExplainNode } from './explain'
import { optimize, type OptimizerOptions } from './optimizer'
import { parse } from './parser'
import { planSelect, type Catalog } from './planner'
import type { ColumnType, Row, Table } from './types'

export interface ResultColumn {
  name: string
  type: ColumnType
}

export interface QueryResult {
  columns: ResultColumn[]
  rows: Row[]
  /** Set for `EXPLAIN`: the rows are the lines of the plan. */
  explain?: true
  /** Wall-clock time for parse + plan + optimize + execute, in milliseconds. */
  elapsedMs: number
  plan: {
    /** Plan as produced by the planner, before any rewrite. */
    logical: ExplainNode
    /** Plan that actually ran, annotated with the number of rows each operator emitted. */
    optimized: ExplainNode
    /** Rewrites the optimizer applied. */
    optimizations: string[]
  }
}

export interface QueryOptions {
  optimizer?: OptimizerOptions
}

/** An in-memory collection of named tables that can be queried with SQL. */
export class Database implements Catalog {
  private readonly tables = new Map<string, Table>()

  addTable(table: Table): void {
    this.tables.set(table.name.toLowerCase(), table)
  }

  /** Parses CSV text and registers it; the table name is derived from `fileName`. */
  loadCsv(fileName: string, text: string, options?: CsvParseOptions): Table {
    const table = csvToTable(tableNameFromFile(fileName), text, options)
    this.addTable(table)
    return table
  }

  dropTable(name: string): boolean {
    return this.tables.delete(name.toLowerCase())
  }

  getTable(name: string): Table | undefined {
    return this.tables.get(name.toLowerCase())
  }

  tableNames(): string[] {
    return [...this.tables.values()].map((t) => t.name)
  }

  listTables(): Table[] {
    return [...this.tables.values()]
  }

  query(sql: string, options: QueryOptions = {}): QueryResult {
    const started = performance.now()
    const statement = parse(sql)
    const select = statement.kind === 'explain' ? statement.statement : statement
    const logical = planSelect(select, this, sql)
    const { plan, applied } = optimize(logical.root, options.optimizer)

    if (statement.kind === 'explain' && !statement.analyze) {
      return explainResult(formatPlan(describePlan(plan)), {
        elapsedMs: performance.now() - started,
        plan: { logical: describePlan(logical.root), optimized: describePlan(plan), optimizations: applied },
      })
    }

    const { rows, stats } = execute(plan, sql)
    const elapsedMs = performance.now() - started
    const planInfo = { logical: describePlan(logical.root), optimized: describePlan(plan, stats), optimizations: applied }

    if (statement.kind === 'explain') {
      const lines = [formatPlan(planInfo.optimized)]
      if (applied.length > 0) lines.push('', 'Optimizations:', ...applied.map((a) => `  - ${a}`))
      lines.push('', `Rows returned: ${rows.length}`, `Execution time: ${elapsedMs.toFixed(3)} ms`)
      return explainResult(lines.join('\n'), { elapsedMs, plan: planInfo })
    }

    return {
      columns: logical.columns.map((c) => ({ name: c.name, type: c.type })),
      rows,
      elapsedMs,
      plan: planInfo,
    }
  }

  /** Builds and optimizes the plan without executing it. */
  explain(sql: string, options: QueryOptions = {}): QueryResult['plan'] {
    const statement = parse(sql)
    const select = statement.kind === 'explain' ? statement.statement : statement
    const logical = planSelect(select, this, sql)
    const { plan, applied } = optimize(logical.root, options.optimizer)
    return { logical: describePlan(logical.root), optimized: describePlan(plan), optimizations: applied }
  }
}

function explainResult(text: string, rest: Omit<QueryResult, 'columns' | 'rows' | 'explain'>): QueryResult {
  return {
    columns: [{ name: 'plan', type: 'text' }],
    rows: text.split('\n').map((line) => [line]),
    explain: true,
    ...rest,
  }
}

export function isSqlError(error: unknown): error is SqlError {
  return error instanceof SqlError
}
