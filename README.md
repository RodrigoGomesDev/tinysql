# tinysql

[![CI](https://github.com/RodrigoGomesDev/tinysql/actions/workflows/ci.yml/badge.svg)](https://github.com/RodrigoGomesDev/tinysql/actions/workflows/ci.yml)
[![Deploy](https://github.com/RodrigoGomesDev/tinysql/actions/workflows/deploy.yml/badge.svg)](https://github.com/RodrigoGomesDev/tinysql/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-8b7bff.svg)](LICENSE)

A SQL engine written from scratch in TypeScript that runs entirely in your browser: drop in a CSV, query it with SQL, and see the query plan the engine actually executed.

**Live demo:** https://rodrigogomesdev.github.io/tinysql/

![tinysql running a join + aggregate query over the sample movie dataset](docs/screenshot.png)

## Features

- **Hand-written pipeline.** Lexer, recursive-descent parser, planner, rule-based optimizer and a pull-based (Volcano) executor. No SQL, parser or database libraries.
- **Query your own data.** Drop or pick a CSV (or TSV) and it becomes a table named after the file. Column types (`integer`, `float`, `boolean`, `date`, `text`) are inferred, and empty cells become `NULL`. Nothing leaves the browser.
- **Zero-setup demo.** Ships with three synthetic datasets (`movies`, `ratings`, `countries`) and a set of example queries you can click.
- **Subqueries and CTEs.** `WITH`, subqueries in `FROM`, and scalar, `IN` and `EXISTS` subqueries, correlated at any depth.
- **Visual EXPLAIN.** The plan is drawn as a tree (Scan → Filter → Hash Join → Aggregate → Sort → Limit → Project …), with each subquery as its own branch. Each operator shows how many rows it actually produced, and each subquery how many times it ran. You can switch between the plan before and after optimization, and see a list of the rewrites that were applied.
- **Useful errors.** Syntax, semantic and runtime errors give the line and column, an excerpt with a caret under the problem, and "did you mean …?" suggestions for misspelled tables, columns and functions. The editor also underlines the token that caused the error.
- **Editor niceties.** Syntax highlighting uses the engine's own lexer in a tolerant mode. Run with <kbd>Ctrl</kbd>/<kbd>Cmd</kbd> + <kbd>Enter</kbd>.

![Query plan view with row counts per operator](docs/query-plan.png)

## How it works

```
 SQL text
    │
    ▼
┌─────────┐  tokens  ┌──────────┐   AST    ┌──────────┐  logical plan  ┌───────────┐  optimized plan  ┌──────────┐
│  Lexer  │ ───────▶ │  Parser  │ ───────▶ │ Planner  │ ─────────────▶ │ Optimizer │ ───────────────▶ │ Executor │ ──▶ rows
└─────────┘          └──────────┘          └──────────┘                └───────────┘                  └──────────┘
 lexer.ts             parser.ts             planner.ts                  optimizer.ts                   executor.ts
```

1. **Lexer** (`src/core/lexer.ts`) turns the query into keywords, identifiers, literals and operators, and records a source span for every token. In tolerant mode it never throws, which is what the editor uses for highlighting.
2. **Parser** (`src/core/parser.ts`) is a recursive-descent parser with one function per precedence level (`OR` → `AND` → `NOT` → predicates → `+ - ||` → `* / %` → unary → primary). It builds a typed AST (`src/core/ast.ts`).
3. **Planner** (`src/core/planner.ts`) resolves every name against the catalog. It reports unknown or ambiguous columns, checks aggregate placement and `GROUP BY` rules, infers result types, and emits a tree of logical operators. Each column gets a stable id, so later rewrites can move operators without renumbering positions. Aggregates are pulled into an `Aggregate` operator, and `SELECT`/`HAVING`/`ORDER BY` are rewritten to reference its outputs. `ORDER BY` on a column that isn't selected adds a hidden column that is projected away at the end.
4. **Optimizer** (`src/core/optimizer.ts`) applies three rules, to the query and to every subquery:
   - **Constant folding.** Evaluates sub-expressions that reference no columns (`60 * 2` → `120`), simplifies `x AND TRUE`, `x OR FALSE`, and so on, and removes filters that are always true.
   - **Predicate pushdown.** Splits `WHERE` into conjuncts and moves each one as deep as its column references allow, ending inside the table scan. Right-side predicates are not moved below a `LEFT JOIN`, because that would change the result. A cross join with an equality in `WHERE` becomes a hash join. Predicates on a subquery or CTE in `FROM` move below its projection, unless a `LIMIT` is in the way.
   - **Projection pruning.** Works out which columns each operator really needs, top-down, so scans only emit those. `COUNT(*)` reads no columns at all.
5. **Executor** (`src/core/executor.ts`). Every operator is a generator that pulls rows from its children on demand, so `LIMIT` stops upstream work early. Expressions are compiled once into closures with column positions already resolved. Joins with equality keys use a **hash join** (build on the right input, probe with the left one), and everything else uses a nested loop. `GROUP BY` and `DISTINCT` are hash-based. Row counts per operator are recorded for the EXPLAIN view.

### Subqueries

The planner resolves a name against the query's own `FROM` and then outwards; an outer match becomes a parameter of the subquery. At run time a subquery is executed once per distinct set of parameter values and the result is cached, so an uncorrelated one runs once. `EXISTS` stops at the first row. A correlated equality on a scanned column (`o.person_id = p.id`) is answered from a hash index built once per query, shown as `index:` in the plan. CTEs are inlined at each reference.

`src/core` is a framework-free library with no DOM or React imports (an ESLint rule enforces this), exposed through `src/core/index.ts`:

```ts
import { Database } from './src/core'

const db = new Database()
db.loadCsv('movies.csv', csvText)
const { columns, rows, elapsedMs, plan } = db.query('SELECT genre, COUNT(*) FROM movies GROUP BY genre')
```

### EXPLAIN in SQL

`EXPLAIN SELECT ...` returns the optimized plan as text, one line per row in a `plan` column, without running the query. `EXPLAIN ANALYZE SELECT ...` runs it first, so each operator also shows how many rows it produced, followed by the rewrites the optimizer applied, the rows returned and the execution time:

```sql
EXPLAIN ANALYZE
SELECT m.title, COUNT(*) AS votes
FROM movies m JOIN ratings r ON r.movie_id = m.id
WHERE m.year >= 2000
GROUP BY m.title ORDER BY votes DESC LIMIT 5
```

```text
Limit limit 5  (rows=5)
  Sort votes DESC  (rows=5)
    Project m.title, COUNT(*) AS votes  (rows=81)
      Aggregate hash aggregate  (rows=81)
          group by: m.title
          compute: COUNT(*)
        HashJoin INNER  (rows=278)
            keys: m.id = r.movie_id
          Scan movies AS m  (rows=90)
              columns: id, title (2 of 10)
              filter: m.year >= 2000
          Scan ratings AS r  (rows=490)
              columns: movie_id (1 of 4)

Optimizations:
  - Pushed a predicate into the scan of m
  - Pruned 8 unused columns from m
  - Pruned 3 unused columns from r

Rows returned: 5
Execution time: 3.847 ms
```

Runtime errors (for example `-title`) are raised by `EXPLAIN ANALYZE` exactly as by the query itself; a plain `EXPLAIN` never executes, so it only reports the plan.

### Errors

Everything the engine rejects is thrown as a `SqlError` with a `kind` (`syntax`, `semantic`, `runtime` or `csv`), an English `message`, and, when the position is known, `line`, `column`, `span` and a caret `excerpt` (`error.format()` puts them together). Each error also has a stable `code` and its `params`, so an application can write its own message, for example in another language, and fall back to `message` for codes it doesn't handle:

```ts
import { SqlError } from './src/core'

try {
  db.query('SELECT titel FROM movies')
} catch (error) {
  if (error instanceof SqlError) {
    error.code    // 'unknown_column'
    error.params  // { name: 'titel', suggestion: 'title' }
    error.message // "Unknown column 'titel'. Did you mean 'title'?"
  }
}
```

The codes and the parameters of each one are listed in `ErrorParamsByCode` (`src/core/errors.ts`), and `ERROR_MESSAGES` has the English text for every code. Parser errors describe what was found with `foundType` (`end`, `keyword`, `string` or `token`) and `found`.

`src/ui` is the React app built on top of it.

## Supported SQL

```sql
[EXPLAIN [ANALYZE]]
[WITH name [(column, ...)] AS (query), ...]
SELECT [DISTINCT] expr [[AS] alias], ... | * | t.*
[FROM table | (query) [[AS] alias]
   [ [INNER] JOIN t2 ON cond | LEFT [OUTER] JOIN t2 ON cond | CROSS JOIN t2 | , t2 ]...]
[WHERE cond]
[GROUP BY expr | alias | position, ...]
[HAVING cond]
[ORDER BY expr | alias | position [ASC | DESC] [NULLS FIRST | NULLS LAST], ...]
[LIMIT n] [OFFSET n]
```

| Category | Supported |
| --- | --- |
| Literals | integers, decimals, exponents, `'strings'` (with `''` escapes), `TRUE`, `FALSE`, `NULL` |
| Identifiers | case-insensitive; `"quoted"` or `` `backticked` `` for names with spaces |
| Arithmetic | `+ - * / %`, unary `-`, string concatenation `\|\|` |
| Comparison | `= <> != < <= > >=` |
| Logic | `AND`, `OR`, `NOT`, with SQL three-valued logic for `NULL` |
| Predicates | `[NOT] LIKE`, `[NOT] ILIKE` (`%`, `_`, `\` escape), `[NOT] IN (...)`, `[NOT] BETWEEN a AND b`, `IS [NOT] NULL` |
| Conditionals | `CASE WHEN … THEN … [ELSE …] END`, `CASE x WHEN … END` |
| Aggregates | `COUNT(*)`, `COUNT(x)`, `COUNT(DISTINCT x)`, `SUM`, `AVG`, `MIN`, `MAX` (also with `DISTINCT`) |
| Scalar functions | `LOWER`, `UPPER`, `TRIM`, `LENGTH`, `SUBSTR(s, start[, len])`, `ROUND(x[, digits])`, `ABS`, `COALESCE`, `NULLIF` |
| Joins | `INNER` and `LEFT` joins (hash join on equality keys, with extra non-equality conditions allowed), `CROSS` and comma joins |
| Subqueries | `(SELECT …)` as a value, `[NOT] IN (SELECT …)`, `[NOT] EXISTS (SELECT …)`, in `FROM` and joins |
| Comments | `-- line` and `/* block */` |

Semantics worth knowing:

- `/` always returns a float, and division or modulo by zero returns `NULL`.
- Dates are stored as ISO-8601 strings, so they compare and sort chronologically (`WHERE release_date >= '2020-01-01'`). `SUBSTR(date, 1, 4)` gives the year.
- `NULL` sorts as the largest value: last in `ASC`, first in `DESC`. `NULLS FIRST`/`NULLS LAST` override this.
- A subquery used as a value must return one column and at most one row; `IN` over an empty result is `FALSE`, even for `NULL`.
- `HAVING` can refer to a select alias, like `GROUP BY` and `ORDER BY`.
- Identifiers may use any Unicode letter. In CSV files, numbers with leading zeros and integers beyond double precision are read as text.
- `SUM` and `AVG` use compensated summation.
- `ROUND` rounds half away from zero and is decimal-correct (`ROUND(1.005, 2) = 1.01`).

## Running locally

Requires Node.js 22.13+ (or 24+).

```bash
npm install
npm run dev        # http://localhost:5173/tinysql/
npm run build      # type-check and build to dist/
npm run preview    # serve the production build
npm run lint
npm run typecheck
```

The sample datasets are synthetic and deterministic. To regenerate them, run `node scripts/generate-samples.mjs`.

## Testing

```bash
npm test           # run the suite once
npm run coverage   # with a coverage report for src/core
```

The engine has 366 tests (Vitest) with about 98% statement coverage of `src/core`. They cover:

- the lexer and parser, including operator precedence and every syntax error path, with line/column checks;
- CSV parsing (quotes, embedded newlines, CRLF, BOM) and type inference;
- expression semantics, including three-valued logic, `LIKE`, `IN` with `NULL`, and every scalar function;
- filtering, sorting (multi-key, `NULLS FIRST/LAST`, stability), `DISTINCT`, `LIMIT`/`OFFSET`;
- aggregation edge cases (empty input, `NULL` groups, aliases and positions in `GROUP BY`);
- inner, left, cross, self and three-way joins;
- each optimizer rule, plus a check that optimized and unoptimized plans return identical results;
- subqueries and CTEs, with and without the optimizer;
- semantic and runtime errors, including a code and params check for every error the engine can raise;
- end-to-end tests that run the whole pipeline on the bundled datasets and compare against plain JavaScript computations.

## Limitations and possible next steps

- Only `SELECT` is supported: no `INSERT`/`UPDATE`, window functions, `UNION`, recursive CTEs or `RIGHT`/`FULL` joins.
- CTEs cannot refer to columns of an enclosing query, and an aggregate over only outer columns is rejected.
- Correlated subqueries are not decorrelated into joins.
- There is no explicit `CAST` and no real date/time type. Dates are ISO strings, which is enough for comparisons and `SUBSTR`.
- The optimizer is rule-based, not cost-based. Join order follows the query, and the hash table is always built on the right input.
- Everything runs on the main thread and in memory. Large files (hundreds of MB) would need a Web Worker and a columnar storage layout.
- Natural next steps:
  - a vectorized/columnar executor;
  - join reordering based on table statistics;
  - decorrelating subqueries into joins;
  - `UNION`, `INTERSECT` and `EXCEPT`;
  - window functions;
  - moving query execution to a worker.

## License

[MIT](LICENSE) © 2026 Rodrigo Gomes
