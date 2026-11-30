import YAML from "yaml";

import {
  authorizeBranchAccess,
  findDataSchemas,
} from "../utils/dataSourceHelpers.js";
import { profileTable } from "../utils/smart-generation/profiler.js";
import { detectPrimaryKeys } from "../utils/smart-generation/primaryKeyDetector.js";
import { createProgressEmitter } from "../utils/smart-generation/progressEmitter.js";
import { serializeProfile } from "../utils/smart-generation/profileSerializer.js";
import { ColumnType } from "../utils/smart-generation/typeParser.js";
import { parseCubesFromJs } from "../utils/smart-generation/diffModels.js";
import { loadRules } from "../utils/queryRewrite.js";
import { profileRuleFilters } from "../utils/profileRuleFilters.js";
import { emitQueryEvent } from "../utils/eventEmitter.js";
import { assertNoDirectLegacyEnrichmentObject } from "../utils/legacyEnrichmentGuard.js";
import {
  rejectPartitionFilters,
  resolveSharedClickHouseScope,
} from "../utils/sharedClickHouseScope.js";
import tenantDriverFactory from "../utils/tenantDriverFactory.js";

/**
 * Analyze an existing data schema file for user content and reprofile support.
 * Supports both YAML and JS model files.
 *
 * @param {string} code - The YAML/JS source code of the schema file
 * @param {string} fileName - The file name
 * @returns {object} Analysis result
 */
function analyzeExistingModel(code, fileName) {
  const fileFormat =
    fileName.endsWith(".yml") || fileName.endsWith(".yaml") ? "yml" : "js";

  let hasUserContent = false;
  let supportsReprofile = false;
  let hasAIMetrics = false;

  let cubes = [];

  if (fileFormat === "yml") {
    try {
      const parsed = YAML.parse(code);
      cubes = parsed?.cubes || [];
    } catch {
      hasUserContent = true;
    }
  } else {
    // Parse JS model file using VM sandbox
    const jsCubes = parseCubesFromJs(code);
    if (jsCubes) {
      cubes = jsCubes;
    } else {
      // Can't parse JS — treat as user content
      hasUserContent = true;
    }
  }

  for (const cube of cubes) {
    // Check cube-level auto_generated meta
    if (cube?.meta?.auto_generated) {
      supportsReprofile = true;
    }

    // Check for joins, pre_aggregations, segments — these indicate user content
    if (
      cube.joins?.length ||
      cube.pre_aggregations?.length ||
      cube.segments?.length
    ) {
      hasUserContent = true;
    }

    // Check dimensions and measures for field categories
    for (const field of [
      ...(cube.dimensions || []),
      ...(cube.measures || []),
    ]) {
      if (field?.meta?.ai_generated) {
        hasAIMetrics = true;
      } else if (!field?.meta?.auto_generated) {
        hasUserContent = true;
      }
    }
  }

  const suggestedMergeStrategy =
    hasUserContent || hasAIMetrics ? "merge" : "replace";

  // Extract generation_filters from cube meta (if any)
  let previousFilters = null;
  for (const cube of cubes) {
    if (cube.meta?.generation_filters) {
      previousFilters = cube.meta.generation_filters;
      break;
    }
  }

  return {
    file_name: fileName,
    file_format: fileFormat,
    has_user_content: hasUserContent,
    has_ai_metrics: hasAIMetrics,
    supports_reprofile: supportsReprofile,
    suggested_merge_strategy: suggestedMergeStrategy,
    previous_filters: previousFilters,
  };
}

export default async (req, res, cubejs) => {
  const { securityContext } = req;
  const {
    table,
    schema,
    branchId,
    filters: rawFilters,
    nestedFilters: rawNestedFilters,
  } = req.body;

  // Normalize filters: default to empty array if missing/invalid
  const filters = Array.isArray(rawFilters) ? rawFilters : [];
  const nestedFilters = Array.isArray(rawNestedFilters) ? rawNestedFilters : [];

  // 099 T089 (FR-091): tenant attribution for `Table Profiled`. NOTE: the
  // event tenant partition lives on tokenPayload (FraiOS tenant) — NOT the
  // `dataSource.partition` used below for ClickHouse row-scoping, which is a
  // different concept. `dbType` rides the datasource_type dimension.
  const tokenPayload = securityContext?.tokenPayload || {};
  const tenant = {
    accountId: tokenPayload.accountId ?? null,
    partition: tokenPayload.partition ?? null,
    userId: securityContext?.userId ?? null,
  };
  const dbType = securityContext?.userScope?.dataSource?.dbType ?? null;
  const profileStart = Date.now();

  if (!table || !schema) {
    return res.status(400).json({
      code: "profile_table_missing_params",
      message: "The table and schema parameters are required.",
    });
  }

  if (
    (rawFilters !== undefined && !Array.isArray(rawFilters)) ||
    (rawNestedFilters !== undefined && !Array.isArray(rawNestedFilters))
  ) {
    return res.status(400).json({
      code: "profile_table_invalid_filters",
      message:
        "Profile filters must be arrays; invalid scope cannot be ignored.",
    });
  }

  // Verify caller-supplied branchId belongs to the authorized datasource &
  // active partition before profiling or looking up existing models via
  // admin-secret Hasura queries.
  if (branchId) {
    const denied = await authorizeBranchAccess({
      userId: securityContext?.userId,
      dataSourceId: securityContext?.userScope?.dataSource?.dataSourceId,
      branchId,
      readOnly: true,
      allowedTeamIds: securityContext?.allowedTeamIds ?? null,
    });
    if (denied) {
      return res
        .status(denied.status)
        .json({ code: denied.code, message: denied.message });
    }
  }

  let driver;

  try {
    const { partition, internalTables, enforcePartition } =
      resolveSharedClickHouseScope({ securityContext, schema, table });
    assertNoDirectLegacyEnrichmentObject(schema, table);

    if (enforcePartition) {
      rejectPartitionFilters(filters);
    }

    driver = await tenantDriverFactory(cubejs)({ securityContext });

    // Apply query rewrite rules as additional filters.
    // Rules are defined by source table name and add mandatory row-level filters
    // (e.g. partition scoping) based on team/member properties.
    const ruleFilters = profileRuleFilters(
      securityContext.queryRules || (await loadRules()),
      table,
      securityContext.userScope,
    );

    // Merge rule filters with user-specified filters
    const allFilters = [...filters, ...ruleFilters];

    const emitter = createProgressEmitter(res, req.headers.accept);

    // Profile the table
    const profiledTable = await profileTable(driver, schema, table, {
      partition,
      internalTables,
      forcePartition: enforcePartition,
      filters: allFilters,
      nestedFilters,
      emitter,
    });

    // Detect primary keys
    const primaryKeys = await detectPrimaryKeys(driver, schema, table);

    // Look up existing model (non-fatal — skip if JWT expired or other auth issue)
    let existingModel = null;
    if (branchId) {
      try {
        // Use admin secret (no authToken) — the user's JWT may expire
        // during the long-running profiling flow.
        const dataSchemas = await findDataSchemas({ branchId });
        const matchingFile = dataSchemas.find(
          (f) => f.name === `${table}.yml` || f.name === `${table}.js`,
        );

        if (matchingFile) {
          existingModel = analyzeExistingModel(
            matchingFile.code,
            matchingFile.name,
          );
        }
      } catch (schemaErr) {
        console.warn(
          "Could not look up existing model (non-fatal):",
          schemaErr.message || schemaErr,
        );
      }
    }

    // Build array_candidates from profiled columns with columnType === ARRAY
    const arrayCandidates = [];
    for (const [colName, colData] of profiledTable.columns) {
      if (colData.columnType === ColumnType.ARRAY) {
        arrayCandidates.push({
          column: colName,
          element_type: colData.valueType || "String",
          suggested_alias: `${colName}_item`,
        });
      }
    }

    // Build columns response from profiled data — include full stats
    const columnsOutput = [];
    for (const [colName, colData] of profiledTable.columns) {
      const p = colData.profile;
      const col = {
        name: colName,
        raw_type: colData.rawType,
        column_type: colData.columnType,
        value_type: colData.valueType,
        has_values: p.hasValues,
        value_rows: p.valueRows ?? null,
        unique_values: p.uniqueValues ?? null,
        min_value: p.minValue ?? null,
        max_value: p.maxValue ?? null,
        avg_value: p.avgValue ?? null,
        max_array_length: p.maxArrayLength ?? null,
        unique_keys: p.uniqueKeys?.length > 0 ? p.uniqueKeys : null,
        lc_values: p.lcValues || null,
        key_stats:
          p.keyStats && Object.keys(p.keyStats).length > 0 ? p.keyStats : null,
      };

      // Add column description from ClickHouse metadata if available
      const desc = profiledTable.columnDescriptions?.get?.(colName);
      if (desc) col.description = desc;

      columnsOutput.push(col);
    }

    // Serialize the full profile data so the frontend can pass it back to
    // smart_gen_dataschemas — avoids re-profiling ClickHouse a second time.
    const rawProfile = serializeProfile(profiledTable, primaryKeys);

    const payload = {
      code: "ok",
      database: schema,
      table,
      partition: partition || null,
      row_count: profiledTable.row_count,
      sampled: profiledTable.sampled,
      sample_size: profiledTable.sample_size,
      columns: columnsOutput,
      primary_keys: primaryKeys,
      existing_model: existingModel,
      array_candidates: arrayCandidates,
      raw_profile: rawProfile,
    };

    // 099 T089 (FR-091): the table was profiled. Fire-and-forget; never blocks
    // (FR-007). No ABOUT subject id at profile time (the physical table is not a
    // model version yet) — the house involves anchor it; schema/table ride
    // properties, never dimensions (FR-031).
    emitQueryEvent({
      event: "Table Profiled",
      ...tenant,
      status: "ok",
      dimensions: dbType ? { datasource_type: dbType } : null,
      metrics: {
        duration_ms: Date.now() - profileStart,
        ...(Number.isFinite(Number(profiledTable.row_count))
          ? { record_count: Number(profiledTable.row_count) }
          : {}),
      },
      properties: {
        schema,
        table,
        sampled: profiledTable.sampled ?? null,
        sample_size: profiledTable.sample_size ?? null,
        column_count: columnsOutput.length,
        ...(branchId ? { branch_id: branchId } : {}),
        ...(partition ? { datasource_partition: partition } : {}),
      },
    });

    emitter.complete(payload);
  } catch (err) {
    console.error(err);

    // 099 T089 (FR-091): profiling failed — audit the error outcome.
    emitQueryEvent({
      event: "Table Profiled",
      ...tenant,
      status: "error",
      dimensions: dbType ? { datasource_type: dbType } : null,
      metrics: { duration_ms: Date.now() - profileStart },
      properties: {
        schema,
        table,
        ...(branchId ? { branch_id: branchId } : {}),
        error_message: err?.message || String(err),
      },
    });

    if (driver && driver.release) {
      await driver.release();
    }

    res.status(err.status || 500).json({
      code: "profile_table_error",
      message: err.message || err,
    });
  }
};
