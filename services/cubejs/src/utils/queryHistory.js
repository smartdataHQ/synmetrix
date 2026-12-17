import { fetchGraphQL } from "./graphql.js";

const INSERT = `
  mutation RecordQueryHistory($requests: [request_logs_insert_input!]!) {
    insert_request_logs(objects: $requests, on_conflict: {
      constraint: request_logs_request_id_key, update_columns: []
    }) { affected_rows }
  }
`;

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const BATCH = 50;
const MAX_PENDING = 1000;

// Project the same terminal event into the existing tenant-scoped Hasura
// relationships. A nested insert cannot attach diagnostics to another
// datasource's request if a client reuses a request ID.
export function historyRow({ userId, properties, metrics, status, timestamp }, diagnostics = {}) {
  const { datasource_id, request_id, path } = properties ?? {};
  if (!UUID.test(userId) || !UUID.test(datasource_id) ||
      typeof request_id !== "string" || !request_id || request_id.length > 256) {
    return null;
  }
  const duration = metrics?.duration_ms ?? 0;
  const start = new Date(Date.parse(timestamp) - duration);
  if (!Number.isFinite(start.getTime())) return null;
  return {
    request_id,
    user_id: userId,
    datasource_id,
    path,
    start_time: start.toISOString(),
    end_time: timestamp,
    created_at: timestamp,
    request_event_logs: {
      data: [{
        event: "Query Executed",
        timestamp,
        path,
        duration,
        error: status === "error" ? diagnostics.error || "Load failed" : null,
        query_sql: diagnostics.sql ?? null,
      }],
    },
  };
}

// This is a best-effort UI projection, independent of semantic event delivery.
// One bounded write at a time, even when Hasura is stalled.
export function createHistoryWriter(write = fetchGraphQL) {
  const pending = new Map();
  let busy = false;
  let dropped = 0;

  function enqueue(row) {
    if (!row || pending.has(row.request_id)) return;
    if (pending.size >= MAX_PENDING) {
      pending.delete(pending.keys().next().value);
      dropped++;
    }
    pending.set(row.request_id, row);
  }

  async function flush() {
    if (busy || !pending.size) return;
    busy = true;
    const requests = [];
    for (const [key, item] of pending) {
      pending.delete(key);
      requests.push(item);
      if (requests.length === BATCH) break;
    }
    if (dropped) {
      console.warn("query_history_overflow", { dropped });
      dropped = 0;
    }
    try {
      const result = await write(INSERT, { requests }, null, { signal: AbortSignal.timeout(5000) });
      if (result?.data?.insert_request_logs?.affected_rows == null) throw new Error();
    } catch {
      // Do not log a Hasura error body: it can contain private query details.
      console.warn("query_history_write_failed", { count: requests.length });
    } finally {
      busy = false;
    }
  }

  return { enqueue, flush };
}

const history = createHistoryWriter();
let timer;

export function recordQueryHistory(args, diagnostics) {
  const row = historyRow(args, diagnostics);
  if (!row) return;
  history.enqueue(row);
  if (!timer) {
    timer = setInterval(history.flush, 500);
    timer.unref();
  }
}
