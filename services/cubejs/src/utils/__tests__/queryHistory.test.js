import assert from "node:assert/strict";
import { test } from "node:test";
import { createHistoryWriter, historyRow } from "../queryHistory.js";
import { buildQueryEvent } from "../eventEmitter.js";

const sample = {
  userId: "9e4a0095-4b9f-4cd3-b1c3-e45c489de97a",
  partition: "example.test",
  status: "ok",
  timestamp: "2026-01-01T00:00:01.000Z",
  properties: {
    request_id: "request-1",
    datasource_id: "671cc609-824f-48e3-9f1e-8019de43593f",
    path: "/api/v1/load",
  },
  metrics: { duration_ms: 120 },
};

test("same-millisecond requests have distinct, reproducible event identities", () => {
  const query = { ...sample, event: "Query Executed" };
  const first = buildQueryEvent(query);
  assert.equal(first.message_id, buildQueryEvent(query).message_id);
  const second = buildQueryEvent({ ...query, properties: { ...sample.properties, request_id: "other" } });
  assert.notEqual(first.event_gid, second.event_gid);
});

test("projects only scoped fields, duration and a single nested diagnostic", () => {
  const row = historyRow({ ...sample, query: "private", status: "error" }, { error: "User Error" });
  assert.equal(row.start_time, "2026-01-01T00:00:00.880Z");
  assert.equal(row.end_time, sample.timestamp);
  assert.equal(row.user_id, sample.userId);
  assert.equal(row.datasource_id, sample.properties.datasource_id);
  assert.equal(row.request_id, sample.properties.request_id);
  assert.deepEqual(row.request_event_logs.data, [{
    event: "Query Executed", duration: 120, path: "/api/v1/load",
    timestamp: sample.timestamp, error: "User Error", query_sql: null,
  }]);
  assert.doesNotMatch(JSON.stringify(row), /private/);
  assert.equal(historyRow({ ...sample, userId: null }), null);
  assert.equal(historyRow({ ...sample, properties: { request_id: "a" } }), null);
});

test("caps pending summaries and batches and permits one in-flight write", async (t) => {
  const calls = [];
  let finish;
  const warning = t.mock.method(console, "warn", () => {});
  const writer = createHistoryWriter((query, vars, token, { signal }) => {
    calls.push(vars.requests);
    assert.ok(signal instanceof AbortSignal);
    return new Promise(resolve => { finish = resolve; });
  });
  const row = historyRow(sample);
  for (let i = 0; i < 1100; i++) writer.enqueue({ ...row, request_id: String(i) });
  writer.enqueue({ ...row, request_id: "100", user_id: "different" });
  const pending = writer.flush();
  await writer.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 50);
  assert.equal(calls[0][0].request_id, "100");
  assert.equal(calls[0][0].user_id, sample.userId);
  assert.deepEqual(warning.mock.calls[0].arguments[1], { dropped: 100 });
  finish({ data: { insert_request_logs: { affected_rows: 50 } } });
  await pending;
  assert.equal(warning.mock.callCount(), 1);
});

test("a failed Hasura write cannot block the next batch or leak server error details", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  const calls = [];
  const writer = createHistoryWriter(async (_, { requests }) => {
    calls.push(requests);
    throw new Error("private payload");
  });
  writer.enqueue(historyRow(sample));
  await writer.flush();
  writer.enqueue(historyRow({ ...sample, properties: { ...sample.properties, request_id: "next" } }));
  await writer.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0].request_id, "next");
  assert.doesNotMatch(JSON.stringify(warning.mock.calls.map(c => c.arguments)), /private/);
});
