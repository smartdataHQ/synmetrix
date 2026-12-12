/**
 * Filter builder — constructs validated SQL WHERE clauses from an array
 * of filter descriptors.
 *
 * Used by the smart-generation pipeline to apply user-specified filters
 * when profiling or querying ClickHouse tables.
 */

import {
  SAFE_SQL_COLUMN_RE,
  escapeSqlStringLiteral,
} from '../sharedClickHouseScope.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_FILTERS = 10;

const SUPPORTED_OPERATORS = new Set([
  '=', '!=', '>', '>=', '<', '<=',
  'IN', 'NOT IN',
  'LIKE',
  'IS NULL', 'IS NOT NULL',
]);

const UNARY_OPERATORS = new Set(['IS NULL', 'IS NOT NULL']);

// ---------------------------------------------------------------------------
// Value coercion helpers
// ---------------------------------------------------------------------------

/**
 * Escape a string value for safe SQL interpolation.
 * Backslashes and single quotes are escaped: O'Brien → 'O''Brien'.
 *
 * @param {string} val
 * @returns {string} Single-quoted escaped string
 */
function escapeString(val) {
  return `'${escapeSqlStringLiteral(val)}'`;
}

/**
 * Coerce a single value to its SQL literal representation.
 *
 * @param {*} val
 * @returns {string}
 */
const ISO_DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;

function coerceValue(val) {
  if (typeof val === 'boolean') {
    return val ? '1' : '0';
  }

  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new Error(`Invalid numeric filter value: ${val}`);
    }
    return String(val);
  }

  // Attempt numeric coercion for string-encoded numbers
  if (typeof val === 'string') {
    const num = Number(val);
    if (val !== '' && Number.isFinite(num) && String(num) === val) {
      return val;
    }
    // ISO 8601 date-time with a 'T' or a zone ("2026-11-28T00:00:00Z"): ClickHouse's basic
    // date-time parsing rejects these when comparing against a DateTime/DateTime64 column, so
    // parse them explicitly (the same form the aggregates use). Plain dates and
    // "YYYY-MM-DD hh:mm:ss" stay quoted strings.
    if (ISO_DATE_TIME_RE.test(val) && /T|Z$|[+-]\d{2}:?\d{2}$/i.test(val)) {
      return `parseDateTime64BestEffort(${escapeString(val)}, 3)`;
    }
    // Any other string (plain dates included) — quote it
    return escapeString(val);
  }

  return escapeString(String(val));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Build a SQL WHERE clause string from an array of filter descriptors.
 *
 * @param {Array<{ column: string, operator: string, value: * }>} filters
 * @param {string[]} tableColumns - Valid column names for the target table
 * @returns {string} SQL WHERE clause with leading ` WHERE `, or empty string
 */
export function buildFilterWhereClause(filters, tableColumns) {
  if (!filters || !Array.isArray(filters) || filters.length === 0) {
    return '';
  }

  if (filters.length > MAX_FILTERS) {
    throw new Error(
      `Too many filters: ${filters.length} exceeds maximum of ${MAX_FILTERS}`
    );
  }

  const columnSet = new Set(tableColumns);
  const conditions = [];

  for (const filter of filters) {
    const { column, operator, value } = filter;

    // -- Column validation --------------------------------------------------
    if (
      typeof column !== 'string' ||
      !SAFE_SQL_COLUMN_RE.test(column) ||
      !columnSet.has(column)
    ) {
      throw new Error(
        `Invalid filter column "${column}". ` +
        `Valid columns: ${tableColumns.join(', ')}`
      );
    }

    // -- Operator validation ------------------------------------------------
    const op = String(operator).toUpperCase();
    if (!SUPPORTED_OPERATORS.has(op)) {
      throw new Error(
        `Unsupported filter operator "${operator}". ` +
        `Supported: ${[...SUPPORTED_OPERATORS].join(', ')}`
      );
    }

    // -- Unary operators (IS NULL / IS NOT NULL) ----------------------------
    if (UNARY_OPERATORS.has(op)) {
      conditions.push(`${column} ${op}`);
      continue;
    }

    // -- IN / NOT IN --------------------------------------------------------
    if (op === 'IN' || op === 'NOT IN') {
      if (!Array.isArray(value) || value.length === 0) {
        throw new Error(
          `Operator ${op} requires a non-empty array value for column "${column}"`
        );
      }
      const items = value.map(coerceValue).join(', ');
      conditions.push(`${column} ${op} (${items})`);
      continue;
    }

    // -- Binary comparison / LIKE -------------------------------------------
    conditions.push(`${column} ${op} ${coerceValue(value)}`);
  }

  return ` WHERE ${conditions.join(' AND ')}`;
}
