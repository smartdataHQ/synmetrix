import { readFileSync } from "node:fs";

import { normalizePartition } from "./partitionScope.js";

/**
 * Shared ClickHouse tenant isolation & SQL identifier validation helpers.
 *
 * Security invariant (C2):
 * - All teams created on first login share the platform ClickHouse cluster
 *   (`etc/default-datasources.json`, database `cst`) while `team.settings.internal_tables`
 *   may be empty (`[]`).
 * - Any ClickHouse data-reading route (`columnValues`, `profileTable`,
 *   `discoverNested`, `smartGenerate`, `profiler`) targeting a shared ClickHouse
 *   datasource or shared platform schema MUST ALWAYS enforce `partition = <teamPartition>`
 *   (failing closed if no partition can be resolved or if the table lacks a
 *   `partition` column), reject `system` / `information_schema` access on the
 *   shared store, reject caller-supplied filters on `partition`, and strictly
 *   validate all SQL identifiers.
 */

export const SAFE_SQL_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
export const SAFE_SQL_COLUMN_RE =
  /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;

const DEFAULT_SHARED_SCHEMAS = ["cst", "ql"];
const DEFAULT_SHARED_HOSTS = ["db.contextsuite.com", "host.docker.internal"];
const FORBIDDEN_SHARED_SCHEMAS = new Set(["system", "information_schema"]);

let cachedDefaultTemplates = null;
let cachedDefaultTemplatesPath = null;

function loadDefaultDatasourceTemplates() {
  const configPath =
    process.env.DEFAULT_DATASOURCES_CONFIG ||
    "/etc/synmetrix/default-datasources.json";
  if (
    cachedDefaultTemplates !== null &&
    cachedDefaultTemplatesPath === configPath
  ) {
    return cachedDefaultTemplates;
  }
  cachedDefaultTemplatesPath = configPath;
  try {
    const raw = readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    cachedDefaultTemplates = Array.isArray(parsed) ? parsed : [];
  } catch {
    cachedDefaultTemplates = [];
  }
  return cachedDefaultTemplates;
}

function getSharedSchemas() {
  const set = new Set(DEFAULT_SHARED_SCHEMAS);
  const envRaw = process.env.SHARED_CLICKHOUSE_SCHEMAS || "";
  for (const item of envRaw.split(",")) {
    const norm = item.trim().toLowerCase();
    if (norm) set.add(norm);
  }
  for (const tpl of loadDefaultDatasourceTemplates()) {
    if (String(tpl?.db_type || "").toLowerCase() === "clickhouse") {
      const db = String(tpl?.db_params?.database || "").trim().toLowerCase();
      if (db) set.add(db);
    }
  }
  return set;
}

function getSharedHosts() {
  const set = new Set(DEFAULT_SHARED_HOSTS);
  const envRaw = process.env.SHARED_CLICKHOUSE_HOSTS || "";
  for (const item of envRaw.split(",")) {
    const norm = item.trim().toLowerCase();
    if (norm) set.add(norm);
  }
  for (const tpl of loadDefaultDatasourceTemplates()) {
    if (String(tpl?.db_type || "").toLowerCase() === "clickhouse") {
      const host = String(tpl?.db_params?.host || "").trim().toLowerCase();
      if (host) set.add(host);
    }
  }
  return set;
}

export function escapeSqlStringLiteral(val) {
  return String(val).replace(/\\/g, "\\\\").replace(/'/g, "''");
}

export function assertSafeSqlIdentifier(value, label = "identifier") {
  if (typeof value !== "string" || !SAFE_SQL_IDENTIFIER_RE.test(value)) {
    const err = new Error(
      `Invalid SQL ${label}: must match ${SAFE_SQL_IDENTIFIER_RE}`,
    );
    err.status = 400;
    throw err;
  }
  return value;
}

export function assertSafeColumnIdentifier(value, label = "column") {
  if (typeof value !== "string" || !SAFE_SQL_COLUMN_RE.test(value)) {
    const err = new Error(
      `Invalid SQL ${label}: must match ${SAFE_SQL_COLUMN_RE}`,
    );
    err.status = 400;
    throw err;
  }
  return value;
}

export function isSharedClickHouseSchema(schema) {
  if (typeof schema !== "string" || !schema.trim()) return false;
  return getSharedSchemas().has(schema.trim().toLowerCase());
}

/**
 * Determine whether a datasource / schema targets the shared multi-tenant
 * platform ClickHouse store.
 */
export function isSharedClickHouseStore(dataSource, schema) {
  const dbType = String(dataSource?.dbType || dataSource?.db_type || "")
    .trim()
    .toLowerCase();
  const isChOrUnspecified = !dbType || dbType === "clickhouse";
  if (!isChOrUnspecified) return false;

  if (isSharedClickHouseSchema(schema)) return true;

  const dbParams = dataSource?.dbParams || dataSource?.db_params || {};
  const host = String(dbParams.host || "").trim().toLowerCase();
  const database = String(dbParams.database || "").trim().toLowerCase();

  if (dbParams.sharedPlatformStore === true) return true;
  if (database && getSharedSchemas().has(database)) return true;
  if (host && getSharedHosts().has(host)) return true;

  return false;
}

function trimNonEmpty(val) {
  if (typeof val !== "string") return null;
  const t = val.trim();
  return t.length > 0 ? t : null;
}

/**
 * Resolve the authoritative tenant partition for a ClickHouse request.
 * Fails closed (403) if the token partition conflicts with the datasource's
 * team partition.
 */
export function resolveClickHousePartition(securityContext) {
  const dsPartition = trimNonEmpty(
    securityContext?.userScope?.dataSource?.partition,
  );
  const tokenPartition = trimNonEmpty(securityContext?.tokenPayload?.partition);
  const teamPartition = trimNonEmpty(
    securityContext?.userScope?.teamProperties?.partition,
  );

  if (
    dsPartition &&
    tokenPartition &&
    normalizePartition(dsPartition) !== normalizePartition(tokenPartition)
  ) {
    const err = new Error(
      "Caller token partition does not match datasource team partition",
    );
    err.status = 403;
    throw err;
  }

  return dsPartition || tokenPartition || teamPartition || null;
}

/**
 * Reject caller-supplied filters targeting the `partition` column so callers
 * cannot attempt to override or probe foreign tenant partitions.
 */
export function rejectPartitionFilters(filters) {
  if (!Array.isArray(filters)) return;
  for (const f of filters) {
    const col = String(f?.column || "").trim().toLowerCase();
    if (col === "partition") {
      const err = new Error(
        'Caller-supplied filters on the "partition" column are not permitted',
      );
      err.status = 403;
      throw err;
    }
  }
}

/**
 * Validate identifiers and compute mandatory partition enforcement for
 * ClickHouse data-reading routes (`columnValues`, `profileTable`,
 * `discoverNested`, `smartGenerate`).
 *
 * Fails closed (403) when:
 * - targeting a shared ClickHouse datasource with a forbidden system schema
 *   (`system`, `information_schema`),
 * - targeting a shared ClickHouse datasource or internal table without a
 *   resolved tenant partition, or
 * - token partition conflicts with datasource team partition.
 */
export function resolveSharedClickHouseScope({
  securityContext,
  schema,
  table,
}) {
  assertSafeSqlIdentifier(schema, "schema");
  assertSafeSqlIdentifier(table, "table");

  const dataSource = securityContext?.userScope?.dataSource || {};
  const configuredInternalTables = Array.isArray(dataSource.internalTables)
    ? dataSource.internalTables
    : [];
  const partition = resolveClickHousePartition(securityContext);
  const sharedStore = isSharedClickHouseStore(dataSource, schema);
  const tableInInternal = configuredInternalTables.includes(table);

  if (sharedStore && FORBIDDEN_SHARED_SCHEMAS.has(schema.toLowerCase())) {
    const err = new Error(
      `Access to schema "${schema}" is not permitted on a shared ClickHouse datasource`,
    );
    err.status = 403;
    throw err;
  }

  const enforcePartition = sharedStore || tableInInternal;
  if (enforcePartition && !partition) {
    const err = new Error(
      "Partition scope is required to query a shared ClickHouse datasource",
    );
    err.status = 403;
    throw err;
  }

  const internalTables =
    enforcePartition && !configuredInternalTables.includes(table)
      ? [...configuredInternalTables, table]
      : configuredInternalTables;

  return {
    partition,
    internalTables,
    sharedStore,
    enforcePartition,
  };
}

/**
 * Verify that a table queried under mandatory partition enforcement actually
 * contains a `partition` column (prevents querying unpartitioned tables on a
 * shared ClickHouse host).
 */
export function assertHasPartitionColumn(columnNames, schema, table) {
  const hasPartition = Array.isArray(columnNames)
    ? columnNames.includes("partition")
    : columnNames instanceof Set
      ? columnNames.has("partition")
      : false;
  if (!hasPartition) {
    const err = new Error(
      `Table "${schema}.${table}" on shared ClickHouse datasource does not have a partition column`,
    );
    err.status = 403;
    throw err;
  }
}
