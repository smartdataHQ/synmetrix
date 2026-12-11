import { randomUUID } from "crypto";

import sqlstring from "sqlstring";
import * as prepareAnnotationModule from "@cubejs-backend/api-gateway/dist/src/helpers/prepare-annotation.js";
// The root export: 1.8 renamed the dist enum to QueryTypeEnum.
import { QueryType } from "@cubejs-backend/api-gateway";
import {
  deriveExportColumnsFromLoad,
  getLoadRequestFormat,
  getLoadRequestQuery,
} from "../utils/loadExportUtils.js";
import {
  canSemanticStreamLoadExport,
  resolveLoadExportCapabilities,
} from "../utils/loadExportCapabilities.js";
import { validateFormat } from "../utils/formatValidator.js";
import {
  escapeCSVField,
  writeRowStreamAsCSV,
  writeTextChunk,
} from "../utils/csvSerializer.js";
import {
  BUFFERED_ARROW_ROW_LIMIT,
  writeBinaryChunk,
  writeRowStreamAsArrow,
} from "../utils/arrowSerializer.js";
import { emitQueryEvent } from "../utils/eventEmitter.js";
import tenantDriverFactory from "../utils/tenantDriverFactory.js";
import {
  assertNoLegacyEnrichmentQuery,
  assertNoLegacyEnrichmentSql,
} from "../utils/legacyEnrichmentGuard.js";

// Exports are not held to Cube's JSON limits (specs/009-query-output).
const STREAMED_EXPORT_ROW_LIMIT = 1_000_000;

const prepareAnnotation =
  typeof prepareAnnotationModule.prepareAnnotation === "function"
    ? prepareAnnotationModule.prepareAnnotation
    : prepareAnnotationModule.default;
const CSV_HEADERS = {
  "Content-Type": "text/csv",
  "Content-Disposition": 'attachment; filename="query-result.csv"',
};
const ARROW_HEADERS = {
  "Content-Type": "application/vnd.apache.arrow.stream",
  "Content-Disposition": 'attachment; filename="query-result.arrow"',
};
const ARROW_FIELD_MAPPING_HEADER = "X-Synmetrix-Arrow-Field-Mapping";
const ARROW_FIELD_MAPPING_ENCODING_HEADER =
  "X-Synmetrix-Arrow-Field-Mapping-Encoding";
const ARROW_FIELD_MAPPING_ENCODING = "base64url-json";
const CSV_STREAM_CHUNK_SIZE = 128 * 1024;
const CLICKHOUSE_NULL_TOKEN_RE = /(?<=,|^)\\N(?=,|\r?\n|$)/g;

function getRequestId(req) {
  return (
    req.get?.("x-request-id") ||
    req.get?.("traceparent") ||
    `${randomUUID()}-span-1`
  );
}

function isClickHouseContext(securityContext) {
  const dbType = securityContext?.userScope?.dataSource?.dbType;
  return typeof dbType === "string" && dbType.toLowerCase() === "clickhouse";
}

function removeTrailingSemicolon(query) {
  const trimmed = String(query ?? "").trimEnd();
  let lastNonSemiIdx = trimmed.length;
  for (let i = lastNonSemiIdx; i > 0; i--) {
    if (trimmed[i - 1] !== ";") {
      lastNonSemiIdx = i;
      break;
    }
  }
  return lastNonSemiIdx !== trimmed.length
    ? trimmed.slice(0, lastNonSemiIdx)
    : trimmed;
}

function normalizeClickHouseCSVLine(line) {
  const normalized = line.replace(CLICKHOUSE_NULL_TOKEN_RE, "");
  if (normalized.endsWith("\r\n")) return normalized;
  if (normalized.endsWith("\n")) return normalized.slice(0, -1) + "\r\n";
  return normalized + "\r\n";
}

function createAbortController(res) {
  const abortController = new AbortController();
  let responseFinished = false;

  res.on("finish", () => {
    responseFinished = true;
  });

  res.on("close", () => {
    if (!responseFinished && !abortController.signal.aborted) {
      abortController.abort();
    }
  });

  return abortController;
}

async function runMiddleware(middleware, req, res) {
  await new Promise((resolve, reject) => {
    let settled = false;

    const next = (err) => {
      if (settled) return;
      settled = true;
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    Promise.resolve(middleware(req, res, next))
      .then(() => {
        if (settled) return;
        settled = true;
        resolve();
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
  });
}

function getGatewayErrorStatus(err) {
  if (err?.error === "Continue wait") return 200;
  if (err?.type === "UserError") return 400;
  if (err?.error) return 400;
  return err?.status || 500;
}

function sendGatewayError(res, err, statusOverride) {
  if (res.headersSent) {
    if (!res.writableEnded) res.destroy();
    return;
  }

  res.status(statusOverride || getGatewayErrorStatus(err)).json(err);
}

function emitGatewayHandledError(
  apiGateway,
  res,
  context,
  query,
  error,
  requestStarted,
) {
  if (typeof apiGateway?.handleError !== "function") {
    sendGatewayError(res, {
      error: error?.message || error?.error || String(error),
    });
    return;
  }

  let payload = null;
  let status;

  apiGateway.handleError({
    e: error,
    context,
    query,
    requestStarted,
    res: (message, options = {}) => {
      payload = message;
      status = options.status;
    },
  });

  if (payload) {
    sendGatewayError(res, payload, status);
  }
}

function getAliasNameToMember(plan) {
  return plan?.streamingQuery?.aliasNameToMember || null;
}

function getChangedAliasNameToMember(plan) {
  const aliasNameToMember = getAliasNameToMember(plan);
  if (!aliasNameToMember) return null;

  const changedAliasNameToMember = Object.fromEntries(
    Object.entries(aliasNameToMember).filter(
      ([alias, member]) => alias !== member,
    ),
  );

  return Object.keys(changedAliasNameToMember).length > 0
    ? changedAliasNameToMember
    : null;
}

function getResponseHeader(res, name) {
  if (typeof res.getHeader === "function") {
    const value = res.getHeader(name);
    if (value != null) return value;
  }

  if (typeof res.get === "function") {
    const value = res.get(name);
    if (value != null) return value;
  }

  return res.headers?.[name] ?? res.headers?.[name.toLowerCase()];
}

function appendResponseHeaderValues(res, name, values) {
  const existing = getResponseHeader(res, name);
  const currentValues = Array.isArray(existing)
    ? existing.flatMap((value) => String(value).split(","))
    : typeof existing === "string"
      ? existing.split(",")
      : [];
  const normalized = new Set(
    currentValues
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => value.toLowerCase()),
  );
  const mergedValues = currentValues
    .map((value) => value.trim())
    .filter(Boolean);

  for (const value of values) {
    const normalizedValue = value.toLowerCase();
    if (!normalized.has(normalizedValue)) {
      normalized.add(normalizedValue);
      mergedValues.push(value);
    }
  }

  res.set(name, mergedValues.join(", "));
}

function setNativeArrowFieldMappingHeaders(res, plan) {
  const aliasNameToMember = getChangedAliasNameToMember(plan);
  if (!aliasNameToMember) return;

  const encodedMapping = Buffer.from(
    JSON.stringify(aliasNameToMember),
    "utf8",
  ).toString("base64url");

  res.set(ARROW_FIELD_MAPPING_HEADER, encodedMapping);
  res.set(ARROW_FIELD_MAPPING_ENCODING_HEADER, ARROW_FIELD_MAPPING_ENCODING);
  appendResponseHeaderValues(res, "Access-Control-Expose-Headers", [
    ARROW_FIELD_MAPPING_HEADER,
    ARROW_FIELD_MAPPING_ENCODING_HEADER,
  ]);
}

function rewriteNativeCsvHeader(line, aliasNameToMember) {
  const stripped = line.replace(/\r?\n$/, "");
  const aliases = stripped.length > 0 ? stripped.split(",") : [];
  const members = aliases.map((alias) => {
    const unquoted =
      alias.startsWith('"') && alias.endsWith('"')
        ? alias.slice(1, -1).replace(/""/g, '"')
        : alias;
    return escapeCSVField(aliasNameToMember?.[unquoted] || unquoted);
  });
  return members.join(",") + "\r\n";
}

async function prepareLoadContext(req, res, cubejs) {
  const apiGateway = cubejs.apiGateway();

  await runMiddleware(apiGateway.checkAuth, req, res);
  if (res.headersSent) return null;

  await runMiddleware(apiGateway.requestContextMiddleware, req, res);
  if (res.headersSent) return null;

  await cubejs.contextRejectionMiddleware(req, res);
  if (res.headersSent) return null;

  if (!req.context) {
    req.context = await apiGateway.contextByReq(
      req,
      req.securityContext,
      getRequestId(req),
    );
  }

  return { apiGateway, context: req.context };
}

async function buildLoadExportPlan(req, res, cubejs, query) {
  const requestStarted = new Date();
  const prepared = await prepareLoadContext(req, res, cubejs);
  if (!prepared) return { handled: true };

  const { apiGateway, context } = prepared;

  try {
    await apiGateway.assertApiScope("data", context.securityContext);
    assertNoLegacyEnrichmentQuery(query);

    const [queryType, normalizedQueries] =
      await apiGateway.getNormalizedQueries(query, context, true);

    if (
      queryType !== QueryType.REGULAR_QUERY ||
      !Array.isArray(normalizedQueries) ||
      normalizedQueries.length !== 1
    ) {
      return { handled: false, unsupported: true };
    }

    const normalizedQuery = normalizedQueries[0];
    const capabilities = resolveLoadExportCapabilities(context.securityContext);
    const compilerApi = await apiGateway.getCompilerApi(context);
    let metaConfig = await compilerApi.metaConfig(context, {
      requestId: context.requestId,
    });
    metaConfig = apiGateway.filterVisibleItemsInMeta(context, metaConfig);

    const annotation = prepareAnnotation(metaConfig, normalizedQuery);
    // Compile against the source database, not Cube Store: Cube's queue
    // refuses to stream an external query ("Streaming queries to Cube Store
    // aren't supported"). Cube's own SQL API streams the same way
    // (gateway.js sqlApiLoad). Rollups in the source database still apply.
    const sqlQuery = (
      await apiGateway.getSqlQueriesInternal(
        context,
        normalizedQueries.map((q) => ({
          ...q,
          disableExternalPreAggregations: true,
        })),
      )
    )[0];
    const streamingQuery = {
      ...sqlQuery,
      query: sqlQuery.sql[0],
      values: sqlQuery.sql[1],
      cacheMode: "stale-if-slow",
      requestId: context.requestId,
      context,
      persistent: true,
      forceNoCache: true,
    };

    // The compiled sqlQuery carries a preAggregations array when the query
    // plan routes through pre-aggregation tables in the source database. The
    // native ClickHouse passthrough cannot resolve those, so flag it and let
    // semantic streaming (which loads them) serve the query.
    const usesPreAggregations =
      Array.isArray(sqlQuery.preAggregations) &&
      sqlQuery.preAggregations.length > 0;

    return {
      handled: false,
      requestStarted,
      apiGateway,
      context,
      capabilities,
      normalizedQuery,
      annotation,
      columns: deriveExportColumnsFromLoad(normalizedQuery, annotation),
      streamingQuery,
      usesPreAggregations,
    };
  } catch (err) {
    emitGatewayHandledError(
      apiGateway,
      res,
      context,
      query,
      err,
      requestStarted,
    );
    return { handled: true };
  }
}

export function authorizeNativeLegacySql(sql) {
  assertNoLegacyEnrichmentSql(sql);
}

async function prepareNativeClickHouseExport(plan) {
  if (!isClickHouseContext(plan.context.securityContext)) {
    return null;
  }

  // Verify the query orchestrator is available — if not, the native
  // passthrough cannot safely determine whether the query is eligible.
  const adapterApi = await plan.apiGateway.getAdapterApi(plan.context);
  const queryOrchestrator = adapterApi.getQueryOrchestrator?.();
  const preAggregations = queryOrchestrator?.getPreAggregations?.();
  if (!preAggregations?.loadAllPreAggregationsIfNeeded) {
    return null;
  }

  // Even when plan.usesPreAggregations is false (the compiler did not
  // indicate pre-aggs), the orchestrator may still resolve lambda tables
  // at runtime.  Those inline tables are not compatible with the native
  // ClickHouse passthrough, so check and bail out if present.
  const { preAggregationsTablesToTempTables, values } =
    await preAggregations.loadAllPreAggregationsIfNeeded(plan.streamingQuery);

  const hasLambdaTables = preAggregationsTablesToTempTables.some(
    ([, preAggregation]) => Boolean(preAggregation.lambdaTable),
  );

  if (hasLambdaTables) {
    return null;
  }

  return {
    query: plan.streamingQuery.query,
    values: values || plan.streamingQuery.values,
  };
}

// One set of ClickHouse settings for every native export: a result past the
// query's own limits errors rather than truncates, and a client that goes
// away (a superseded dashboard load) cancels the read in ClickHouse.
function nativeExportSettings(driver, extra = {}) {
  return {
    ...driver.config?.clickhouseSettings,
    result_overflow_mode: "throw",
    cancel_http_readonly_queries_on_client_close: 1,
    ...extra,
  };
}

async function executeNativeClickHouseCsv(
  res,
  query,
  values,
  driver,
  signal,
  aliasNameToMember,
) {
  const resultSet = await driver.client.query({
    query: sqlstring.format(query, values || []),
    format: "CSVWithNames",
    clickhouse_settings: nativeExportSettings(driver),
    abort_signal: signal,
  });

  let chunk = "";
  let wroteHeader = false;
  let rowCount = 0;
  for await (const rows of resultSet.stream()) {
    for (const row of rows) {
      if (!wroteHeader) {
        chunk += rewriteNativeCsvHeader(row.text, aliasNameToMember);
        wroteHeader = true;
        continue;
      }

      chunk += normalizeClickHouseCSVLine(row.text);
      rowCount += 1;
      if (chunk.length >= CSV_STREAM_CHUNK_SIZE) {
        await writeTextChunk(res, chunk, signal);
        chunk = "";
      }
    }
  }

  if (chunk.length > 0) {
    await writeTextChunk(res, chunk, signal);
  }
  return rowCount;
}

async function executeNativeClickHouseArrow(
  res,
  query,
  values,
  driver,
  signal,
  settings = {},
) {
  const result = await driver.client.exec({
    query: `${removeTrailingSemicolon(sqlstring.format(query, values || []))}\nFORMAT ArrowStream`,
    clickhouse_settings: nativeExportSettings(driver, {
      output_format_arrow_compression_method: "none",
      output_format_arrow_low_cardinality_as_dictionary: 1,
      ...settings,
    }),
    abort_signal: signal,
  });

  const stream =
    typeof result.stream === "function" ? result.stream() : result.stream;

  for await (const chunk of stream) {
    await writeBinaryChunk(res, chunk, signal);
  }
  return Number(result.summary?.result_rows || 0);
}

async function streamSemanticRows(plan) {
  const adapterApi = await plan.apiGateway.getAdapterApi(plan.context);
  return adapterApi.streamQuery(plan.streamingQuery);
}

async function tryHandleLoadExport(req, res, cubejs, query, format) {
  const plan = await buildLoadExportPlan(req, res, cubejs, query);
  if (!plan || plan.handled) return true;
  if (plan.unsupported) return false;

  const abortController = createAbortController(res);

  // 099 T089 (FR-091): `Dataset Exported` audit. Tenant rides tokenPayload
  // (populated by checkAuth, which the gateway checkAuth reuses on /load). Only
  // the branches that actually stream a dataset flip `exported`; the finally
  // emits `ok` for those, the catch emits `error`. Fire-and-forget, never
  // blocks (FR-007), skips when no tenant.
  const securityContext =
    req.securityContext || plan.context?.securityContext || {};
  const tokenPayload = securityContext.tokenPayload || {};
  const exportTenant = {
    accountId: tokenPayload.accountId ?? null,
    partition: tokenPayload.partition ?? null,
    userId: securityContext.userId ?? null,
  };
  const exportDbType = securityContext.userScope?.dataSource?.dbType ?? null;
  const exportStart = Date.now();
  let exported = false;
  let exportPath = null;
  const emitDatasetExported = (status, extra) =>
    emitQueryEvent({
      event: "Dataset Exported",
      ...exportTenant,
      status,
      dimensions: exportDbType ? { datasource_type: exportDbType } : null,
      metrics: { duration_ms: Date.now() - exportStart },
      properties: {
        format,
        ...(exportPath ? { export_path: exportPath } : {}),
        ...(extra || {}),
      },
    });

  try {
    let nativeQuery = null;

    // The native ClickHouse passthrough sends SQL directly to ClickHouse,
    // bypassing the Cube.js query orchestrator.  When pre-aggregations are
    // involved the orchestrator rewrites the SQL to reference temp tables
    // that live in CubeStore — ClickHouse cannot reach those tables, so
    // the native path must be skipped.  The semantic streaming fallback
    // below goes through QueryOrchestrator.streamQuery which loads
    // pre-aggregations and routes to the correct data source.
    if (
      !plan.usesPreAggregations &&
      ((format === "csv" && plan.capabilities.nativeCsvPassthrough) ||
        (format === "arrow" && plan.capabilities.nativeArrowPassthrough)) &&
      isClickHouseContext(plan.context.securityContext)
    ) {
      nativeQuery = await prepareNativeClickHouseExport(plan);
    }

    if (format === "csv" && nativeQuery?.query) {
      authorizeNativeLegacySql(nativeQuery.query);
      const driver = await tenantDriverFactory(cubejs)({
        securityContext: plan.context.securityContext,
      });
      res.set(CSV_HEADERS);
      try {
        await executeNativeClickHouseCsv(
          res,
          nativeQuery.query,
          nativeQuery.values,
          driver,
          abortController.signal,
          getAliasNameToMember(plan),
        );
      } finally {
        // A driver per export: release its sockets whatever the outcome.
        await Promise.resolve(driver.release?.()).catch(() => {});
      }
      exported = true;
      exportPath = "native-clickhouse";
      res.end();
      return true;
    }

    if (format === "arrow" && nativeQuery?.query) {
      authorizeNativeLegacySql(nativeQuery.query);
      const driver = await tenantDriverFactory(cubejs)({
        securityContext: plan.context.securityContext,
      });
      res.set(ARROW_HEADERS);
      setNativeArrowFieldMappingHeaders(res, plan);
      try {
        await executeNativeClickHouseArrow(
          res,
          nativeQuery.query,
          nativeQuery.values,
          driver,
          abortController.signal,
          // A bounded load (a dashboard's) waits for ClickHouse to finish, so a
          // failure arrives as an error status before any row, never mid-stream.
          query.limit > 0 && query.limit <= BUFFERED_ARROW_ROW_LIMIT
            ? { wait_end_of_query: 1 }
            : {},
        );
      } finally {
        // A driver per export: release its sockets whatever the outcome.
        await Promise.resolve(driver.release?.()).catch(() => {});
      }
      exported = true;
      exportPath = "native-clickhouse";
      res.end();
      return true;
    }

    if (!canSemanticStreamLoadExport(format, plan.capabilities)) {
      return false;
    }

    const stream = await streamSemanticRows(plan);

    if (format === "csv") {
      res.set(CSV_HEADERS);
      await writeRowStreamAsCSV(res, stream, {
        columns: plan.columns,
        signal: abortController.signal,
      });
      exported = true;
      exportPath = "semantic-stream";
      res.end();
      return true;
    }

    res.set(ARROW_HEADERS);
    await writeRowStreamAsArrow(res, stream, {
      columns: plan.columns,
      annotation: plan.annotation,
      signal: abortController.signal,
    });
    exported = true;
    exportPath = "semantic-stream";
    res.end();
    return true;
  } catch (err) {
    if (abortController.signal.aborted) return true;

    // 099 T089: the export failed before completing — audit the error outcome.
    // Guard on !exported so a post-stream throw can't double-emit (the finally
    // already records the ok).
    if (!exported) {
      emitDatasetExported("error", {
        error_message: err?.message || String(err),
      });
    }

    emitGatewayHandledError(
      plan.apiGateway,
      res,
      plan.context,
      query,
      err,
      plan.requestStarted,
    );
    return true;
  } finally {
    // 099 T089: a dataset was streamed to the client — audit the success once.
    if (exported) emitDatasetExported("ok");
  }
}

export async function maybeHandleLoadExport(req, res, next, cubejs) {
  if (req.method !== "POST" && req.method !== "GET") {
    next();
    return;
  }

  let format;
  try {
    format = validateFormat(getLoadRequestFormat(req));
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }

  if (format !== "csv" && format !== "arrow") {
    next();
    return;
  }

  const requested = getLoadRequestQuery(req);
  if (!requested || Array.isArray(requested)) {
    next();
    return;
  }
  // A streamed export holds no rows in this process, so one that names no limit
  // gets STREAMED_EXPORT_ROW_LIMIT rather than CUBEJS_DB_QUERY_LIMIT, which guards
  // Cube's buffered answers (JSON /load, SQL API). The request is left as sent:
  // an export that cannot stream falls through to the buffered path, which fills
  // its own limit.
  const query = requested.limit
    ? requested
    : { ...requested, limit: STREAMED_EXPORT_ROW_LIMIT };

  try {
    const handled = await tryHandleLoadExport(req, res, cubejs, query, format);

    if (!handled) {
      next();
    }
  } catch (err) {
    console.error("Semantic load export failed:", err);

    if (res.headersSent) {
      if (!res.writableEnded) res.destroy();
      return;
    }

    res.status(err.status || 500).json({
      error: err.message || String(err),
    });
  }
}

export default maybeHandleLoadExport;
