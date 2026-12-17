import { devLogger } from "@cubejs-backend/server-core/dist/src/core/logger.js";
import { emitQueryLog } from "./eventEmitter.js";

const log = devLogger("info");
// Cube passes the same verified securityContext to the gateway's load hooks.
// Weak keys allow abandoned requests to disappear without a cleanup worker.
const loads = new WeakMap();
const failureTypes = new Set([
  "User Error", "UserError", "Orchestrator error", "Internal Server Error", "Forbidden",
]);

// Only terminal loads become Query Executed events. Never retain a Cube query,
// parameters, raw errors, or the security context in the delivery queue.
export const logging = (message, event) => {
  const { requestId, securityContext: sc } = event ?? {};
  // The development formatter serializes the entire context on errors.
  // Keep request logs useful for correlation without dumping payloads.
  try {
    log(message, requestId || sc ? {
      requestId, duration: event.duration,
      ...(event.error ? { error: message } : {}),
      ...(event.warning ? { warning: message } : {}),
    } : event ?? {});
  } catch {
    // A formatter failure must not interrupt a query or its completion event.
  }
  if (!sc || typeof sc !== "object" || typeof requestId !== "string" ||
      !requestId || requestId.includes("scheduler")) return;

  if (message === "Load Request") {
    loads.set(sc, { requestId });
    return;
  }
  const load = loads.get(sc);
  const active = load?.requestId === requestId;
  if (message === "Load Request SQL" && active && process.env.QUERY_LOG_SQL === "true") {
    const sql = event.sqlQuery?.sql?.[0];
    if (typeof sql === "string" && sql.length <= 4096) load.sql = sql;
    return;
  }
  if (message === "Continue wait") {
    if (active) loads.delete(sc);
    return;
  }
  const failed = active && failureTypes.has(message);
  if (!failed && message !== "Load Request Success") return;
  if (active) loads.delete(sc);

  const ds = sc.userScope?.dataSource;
  const token = sc.tokenPayload;
  const duration = Number(event.duration);
  const path = typeof event.path === "string"
    ? event.path.split("?")[0].slice(0, 256)
    : "/api/v1/load";
  const args = {
    accountId: token?.accountId ?? null,
    partition: token?.partition ?? ds?.partition ?? null,
    userId: sc.userId ?? null,
    status: failed ? "error" : "ok",
    dimensions: {
      surface: "load",
      ...(ds?.dbType ? { datasource_type: ds.dbType } : {}),
    },
    metrics: Number.isFinite(duration) && duration >= 0 ? { duration_ms: duration } : {},
    properties: {
      ...(ds?.dataSourceId ? { datasource_id: String(ds.dataSourceId) } : {}),
      request_id: requestId,
      path,
    },
  };
  // SQL, when explicitly enabled, stays in the access-controlled history only.
  const sql = active && (failed || duration >= 1000) ? load.sql : undefined;
  emitQueryLog(args, { sql, error: failed ? message : undefined });
};
