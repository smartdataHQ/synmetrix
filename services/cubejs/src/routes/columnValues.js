/**
 * Column values endpoint — returns distinct values for a table column.
 *
 * Goes through the same checkAuth → driverFactory pipeline as profile-table.
 * Applies partition filtering from securityContext via the same buildWhereClause
 * function the profiler uses — partition and internalTables come from team
 * settings in the database, not hardcoded.
 *
 * Used as a fallback when no Cube.js model exists for value lookups.
 */

import { buildWhereClause } from "../utils/smart-generation/profiler.js";
import { assertNoDirectLegacyEnrichmentObject } from "../utils/legacyEnrichmentGuard.js";
import {
  assertHasPartitionColumn,
  assertSafeColumnIdentifier,
  escapeSqlStringLiteral,
  rejectPartitionFilters,
  resolveSharedClickHouseScope,
} from "../utils/sharedClickHouseScope.js";
import tenantDriverFactory from "../utils/tenantDriverFactory.js";

export default async (req, res, cubejs) => {
  const { securityContext } = req;
  const {
    table,
    schema,
    column,
    search,
    filters: rawFilters,
    limit: rawLimit,
  } = req.body;

  if (!table || !schema || !column) {
    return res.status(400).json({
      code: "column_values_missing_params",
      message: "The table, schema, and column parameters are required.",
    });
  }

  if (rawFilters !== undefined && !Array.isArray(rawFilters)) {
    return res.status(400).json({
      code: "column_values_invalid_filters",
      message: "Filters must be an array.",
    });
  }

  const limit = Math.min(Math.max(Number(rawLimit) || 100, 1), 500);
  const filters = Array.isArray(rawFilters) ? rawFilters : [];
  let driver;

  try {
    assertSafeColumnIdentifier(column, "column");
    const { partition, internalTables, enforcePartition } =
      resolveSharedClickHouseScope({ securityContext, schema, table });
    assertNoDirectLegacyEnrichmentObject(schema, table);

    if (enforcePartition) {
      if (column.trim().toLowerCase() === "partition") {
        const err = new Error(
          'Querying distinct values of the "partition" column is not permitted',
        );
        err.status = 403;
        throw err;
      }
      rejectPartitionFilters(filters);
    }

    driver = await tenantDriverFactory(cubejs)({ securityContext });

    // Validate column exists via DESCRIBE (prevents injection via column name)
    const describeResult = await driver.query(
      `DESCRIBE TABLE ${schema}.\`${table}\``,
    );
    const columnNames = describeResult.map((row) => row.name);

    if (enforcePartition) {
      assertHasPartitionColumn(columnNames, schema, table);
    }

    if (!columnNames.includes(column)) {
      return res.status(400).json({
        code: "column_values_invalid_column",
        message: `Column "${column}" not found in ${schema}.${table}`,
      });
    }

    // Build WHERE clause through the exact same path the profiler uses,
    // forcing mandatory partition scoping on shared ClickHouse stores even
    // when team.settings.internal_tables is empty.
    const whereClause = buildWhereClause(
      schema,
      table,
      partition,
      internalTables,
      filters,
      columnNames,
      { forcePartition: enforcePartition },
    );

    // Compose the full query — use arrayJoin for nested array columns (dotted names)
    const isNestedColumn = column.includes(".");
    let sql;
    if (isNestedColumn) {
      sql = `SELECT DISTINCT arrayJoin(\`${column}\`) AS v FROM ${schema}.\`${table}\``;
      if (whereClause) {
        sql += whereClause;
        sql += ` AND notEmpty(\`${column}\`)`;
      } else {
        sql += ` WHERE notEmpty(\`${column}\`)`;
      }
    } else {
      sql = `SELECT DISTINCT \`${column}\` AS v FROM ${schema}.\`${table}\``;
      if (whereClause) {
        sql += whereClause;
        sql += ` AND \`${column}\` IS NOT NULL`;
      } else {
        sql += ` WHERE \`${column}\` IS NOT NULL`;
      }
    }

    // Server-side partial match via ILIKE
    if (search && typeof search === "string" && search.trim()) {
      const escaped = escapeSqlStringLiteral(search.trim());
      sql += ` AND toString(\`${column}\`) ILIKE '%${escaped}%'`;
    }

    sql += ` ORDER BY v ASC LIMIT ${limit}`;

    const rows = await driver.query(sql);
    const values = rows
      .map((row) => row.v)
      .filter((v) => v != null)
      .map(String);

    res.json({
      code: "ok",
      column,
      values,
      truncated: values.length >= limit,
    });
  } catch (err) {
    console.error("column-values error:", err);

    if (driver && driver.release) {
      await driver.release();
    }

    res.status(err.status || 500).json({
      code: "column_values_error",
      message: err.message || String(err),
    });
  }
};
