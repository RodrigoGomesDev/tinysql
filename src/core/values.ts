import type { ColumnType, Value } from './types'

const NUMERIC_RE = /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/

/** Numeric view of a value, or `undefined` if it has none. Numeric strings are accepted. */
export function toNumber(value: Value): number | undefined {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' && NUMERIC_RE.test(value)) return Number(value)
  return undefined
}

/**
 * Total-ish ordering used by comparisons and ORDER BY. NULL is handled by callers.
 * Numbers compare numerically (a numeric string compares as a number against a number),
 * everything else compares by string code points, which keeps ISO dates in order.
 */
export function compareValues(a: Exclude<Value, null>, b: Exclude<Value, null>): number {
  if (typeof a === 'number' || typeof b === 'number' || (typeof a === 'boolean' && typeof b === 'boolean')) {
    const x = toNumber(a)
    const y = toNumber(b)
    if (x !== undefined && y !== undefined) return x < y ? -1 : x > y ? 1 : 0
    // A number never equals a non-numeric string; order numbers first for determinism.
    if (x !== undefined) return -1
    if (y !== undefined) return 1
  }
  const s = String(a)
  const t = String(b)
  return s < t ? -1 : s > t ? 1 : 0
}

/** Ordering for sorting that places NULLs according to `nullsFirst`. */
export function compareForSort(a: Value, b: Value, nullsFirst: boolean): number {
  if (a === null && b === null) return 0
  if (a === null) return nullsFirst ? -1 : 1
  if (b === null) return nullsFirst ? 1 : -1
  return compareValues(a, b)
}

/** Key used for hashing (GROUP BY, DISTINCT, hash joins): equal values share a key. */
export function hashKey(values: readonly Value[]): string {
  let key = ''
  for (const v of values) {
    if (v === null) key += 'n|'
    else if (typeof v === 'number') key += `d${v}|`
    else if (typeof v === 'boolean') key += v ? 'd1|' : 'd0|'
    else key += `s${v.length}:${v}|`
  }
  return key
}

export function isNumericType(type: ColumnType): boolean {
  return type === 'integer' || type === 'float'
}

export function displayValue(value: Value): string {
  if (value === null) return 'NULL'
  if (typeof value === 'number') {
    if (Number.isInteger(value)) return String(value)
    return String(Math.round(value * 1e10) / 1e10)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return value
}
