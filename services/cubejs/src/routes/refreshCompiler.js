import { verifyAndProvision } from "../utils/directVerifyAuth.js";
import { emitModelEvent } from "../utils/eventEmitter.js";
import { findUser } from "../utils/dataSourceHelpers.js";
import {
  filterUserByPartition,
  isReadOnlyMcpToken,
  resolveActivePartition,
} from "../utils/partitionScope.js";
import { requireOwnerOrAdmin } from "../utils/requireOwnerOrAdmin.js";
import defineUserScope from "../utils/defineUserScope.js";
import { invalidateCompilerForBranch } from "../utils/compilerCacheInvalidator.js";
import { ErrorCode, respondError } from "../utils/errorCodes.js";

/**
 * POST /api/v1/internal/refresh-compiler
 *
 * Invalidate compiler-cache entries scoped to the caller's branch so that
 * subsequent metadata/query requests recompile from the current dataschemas
 * (FR-004). Asynchronous — the eviction happens in-memory, the response
 * returns as soon as keys are removed, recompilation happens on the next
 * downstream request (FR-004a). Idempotent per (branch, schemaVersion)
 * pair (FR-005).
 *
 * Owner/admin required (FR-015 + research.md §R14): refresh affects every
 * other caller sharing the branch, so it carries the same authorisation bar
 * as delete and rollback.
 *
 * Direct-verify auth — handler owns JWT verification; no
 * x-hasura-datasource-id header required.
 */
export default async function refreshCompiler(req, res, cubejs) {
  const verified = await verifyAndProvision(req);
  if (verified.error) {
    return respondError(
      res,
      verified.error.status,
      verified.error.code,
      verified.error.message
    );
  }
  const { payload, tokenType, userId } = verified;

  if (isReadOnlyMcpToken(payload)) {
    return respondError(
      res,
      403,
      ErrorCode.REFRESH_UNAUTHORIZED,
      "Read-only MCP token cannot refresh compiler cache",
    );
  }

  const { branchId } = req.body || {};
  if (!branchId || typeof branchId !== "string") {
    return respondError(
      res,
      400,
      "refresh_invalid_request",
      "branchId is required"
    );
  }

  const user = await findUser({ userId, includeModelCode: false });
  if (!user?.dataSources?.length) {
    return respondError(
      res,
      404,
      ErrorCode.REFRESH_BRANCH_NOT_VISIBLE,
      "No datasources visible to this caller"
    );
  }

  const partitionScope = resolveActivePartition({
    members: user.members,
    tokenType,
    payload,
  });
  if (partitionScope.enforced && partitionScope.missingPartition) {
    return respondError(
      res,
      403,
      ErrorCode.REFRESH_UNAUTHORIZED,
      "Partition claim required"
    );
  }

  const scoped = filterUserByPartition(user, partitionScope);
  const dataSource = scoped.dataSources.find((ds) =>
    (ds.branches || []).some((b) => b.id === branchId)
  );
  if (!dataSource) {
    const existsOutsidePartition =
      partitionScope.enforced &&
      user.dataSources.some((ds) =>
        (ds.branches || []).some((b) => b.id === branchId)
      );
    if (existsOutsidePartition) {
      return respondError(
        res,
        403,
        ErrorCode.REFRESH_UNAUTHORIZED,
        "Caller's partition does not match the branch's team"
      );
    }
    return respondError(
      res,
      404,
      ErrorCode.REFRESH_BRANCH_NOT_VISIBLE,
      "Branch not found or not visible to this caller"
    );
  }

  if (!requireOwnerOrAdmin(scoped, dataSource.team_id)) {
    return respondError(
      res,
      403,
      ErrorCode.REFRESH_UNAUTHORIZED,
      "Owner or admin role required for refresh"
    );
  }

  let schemaVersion;
  try {
    const scope = defineUserScope(
      scoped.dataSources,
      scoped.members,
      dataSource.id,
      branchId,
      undefined
    );
    schemaVersion = scope?.dataSource?.schemaVersion;
  } catch (err) {
    const status = err?.status || 500;
    return respondError(
      res,
      status,
      ErrorCode.REFRESH_BRANCH_NOT_VISIBLE,
      err?.message || "Unable to resolve branch scope"
    );
  }

  const evicted = invalidateCompilerForBranch(cubejs, schemaVersion);

  // Non-durable observability log (FR-004 refresh is NOT a persistent mutation
  // and does not produce an audit_logs row — SC-007 scope is delete + rollback).
  console.log(
    JSON.stringify({
      level: "info",
      action: "refresh_compiler",
      userId,
      branchId,
      evicted,
      schemaVersion,
      ts: new Date().toISOString(),
    })
  );

  // 099 T087 (FR-091): compiler-cache refresh affects every caller on the
  // branch — record it as a model lifecycle fact. Fire-and-forget (FR-007).
  emitModelEvent({
    event: "Schema Compiler Refreshed",
    accountId: payload?.accountId ?? null,
    partition: payload?.partition ?? null,
    userId,
    modelId: branchId,
    status: "ok",
    metrics: { record_count: evicted },
    properties: { branch_id: branchId, schema_version: schemaVersion, evicted },
  });

  return res.json({ evicted, schemaVersion });
}
