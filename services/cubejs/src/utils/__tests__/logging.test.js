import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const emitQueryLogMock = mock.fn();
const redis = {status: "ready", xadd: mock.fn()};

mock.module("@cubejs-backend/server-core/dist/src/core/logger.js", {
  namedExports: { devLogger: () => () => null },
});
mock.module("../eventEmitter.js", {
  namedExports: { emitQueryLog: emitQueryLogMock },
});
mock.module("../redis.js", {
  defaultExport: redis,
});

const { logging } = await import("../logging.js");

const successEvent = (overrides = {}) => ({
  requestId: "request-1",
  path: "/cubejs-api/v1/load?query=redacted",
  duration: 12,
  query: { measures: ["Orders.count"] },
  securityContext: {
    userId: "person-1",
    tokenPayload: { accountId: "account-1", partition: "tenant.is" },
    userScope: {
      dataSource: {
        dataSourceId: "datasource-1",
        dbType: "clickhouse",
        partition: "datasource-partition.is",
      },
    },
  },
  ...overrides,
});

describe("Query Executed logger attribution", () => {
  beforeEach(() => {
    emitQueryLogMock.mock.resetCalls();
    redis.status = "ready";
    redis.xadd.mock.resetCalls();
  });

  it("uses the verified token attribution stored by checkAuth", async () => {
    await logging("Load Request Success", successEvent());

    assert.equal(emitQueryLogMock.mock.callCount(), 1);
    assert.deepEqual(emitQueryLogMock.mock.calls[0].arguments[0], {
      accountId: "account-1",
      partition: "tenant.is",
      userId: "person-1",
      status: "ok",
      dimensions: { surface: "load", datasource_type: "clickhouse" },
      metrics: { duration_ms: 12 },
      properties: {
        datasource_id: "datasource-1",
        request_id: "request-1",
        path: "/cubejs-api/v1/load",
      },
    });
  });

  it("falls back to the tenant-scoped datasource partition", async () => {
    const event = successEvent();
    event.securityContext.tokenPayload.partition = null;
    event.securityContext.tokenPayload.accountId = null;

    await logging("Load Request Success", event);

    assert.equal(
      emitQueryLogMock.mock.calls[0].arguments[0].partition,
      "datasource-partition.is",
    );
  });

  it("does not copy query payloads into semantic-event properties", async () => {
    await logging("Load Request Success", successEvent());

    const emitted = emitQueryLogMock.mock.calls[0].arguments[0];
    assert.equal(emitted.properties.query, undefined);
    assert.equal(emitted.properties.sql, undefined);
    assert.deepEqual(Object.keys(emitted.properties).sort(), [
      "datasource_id",
      "path",
      "request_id",
    ]);
  });
});

it("records one summary without mutating the request or writing a Valkey trace", () => {
  emitQueryLogMock.mock.resetCalls();
  const event = Object.freeze(successEvent());
  for (const type of ["Load Request", "Query Rewrite", "Executing SQL", "Load Request Success"]) {
    logging(type, event);
  }
  assert.equal(emitQueryLogMock.mock.callCount(), 1);
  assert.equal(redis.xadd.mock.callCount(), 0);
});

it("keeps semantic events working without Valkey and skips scheduler traffic", () => {
  emitQueryLogMock.mock.resetCalls();
  redis.status = "end";
  logging("Load Request Success", successEvent({ requestId: "scheduler-1" }));
  logging("Load Request Success", successEvent());
  assert.equal(emitQueryLogMock.mock.callCount(), 1);
});

it("records terminal gateway errors without the raw error or query and ignores Continue wait", () => {
  emitQueryLogMock.mock.resetCalls();
  const event = successEvent({ error: "private detail" });
  logging("User Error", event);
  logging("Load Request", event);
  logging("Continue wait", event);
  assert.equal(emitQueryLogMock.mock.callCount(), 0);
  logging("Load Request", event);
  logging("User Error", event);
  logging("Internal Server Error", event);
  assert.equal(emitQueryLogMock.mock.callCount(), 1);
  const [args, diagnostic] = emitQueryLogMock.mock.calls[0].arguments;
  assert.equal(args.status, "error");
  assert.equal(diagnostic.error, "User Error");
  assert.doesNotMatch(JSON.stringify([args, diagnostic]), /private detail|Orders.count/);
});

it("limits opt-in SQL to slow or failed loads and never sends it as a semantic property", () => {
  const prev = process.env.QUERY_LOG_SQL;
  try {
    for (const [enabled, duration, length, expected] of [
      ["false", 3000, 50, false], ["true", 30, 50, false],
      ["true", 3000, 50, true], ["true", 3000, 4097, false],
    ]) {
      process.env.QUERY_LOG_SQL = enabled;
      emitQueryLogMock.mock.resetCalls();
      const sql = "X".repeat(length);
      const event = successEvent({ duration, sqlQuery: { sql: [sql, ["private"]] } });
      logging("Load Request", event);
      logging("Load Request SQL", event);
      logging("Load Request Success", event);
      const [args, diagnostic] = emitQueryLogMock.mock.calls[0].arguments;
      assert.equal(diagnostic.sql, expected ? sql : undefined);
      assert.ok(!JSON.stringify(args).includes(sql));
      assert.ok(!JSON.stringify(diagnostic).includes("private"));
    }
  } finally {
    if (prev == null) delete process.env.QUERY_LOG_SQL;
    else process.env.QUERY_LOG_SQL = prev;
  }
});
