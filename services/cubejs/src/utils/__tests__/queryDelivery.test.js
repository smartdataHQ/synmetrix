import assert from "node:assert/strict";
import { mock, test } from "node:test";

const history = mock.fn();
const send = mock.fn();
mock.module("../queryHistory.js", { namedExports: { recordQueryHistory: history } });
mock.module("node-fetch", { defaultExport: send });

test("a stalled inbox cannot accumulate requests or interrupt local query history", async (t) => {
  process.env.FFT_INGRESS_WRITE_KEY = "test-only";
  process.env.LOG_EVENT_BUFFER_MAX = "2";
  process.env.LOG_EVENT_FLUSH_BATCH = "1";
  const intervals = t.mock.method(globalThis, "setInterval", () => ({ unref() {} }));
  const warn = t.mock.method(console, "warn", () => {});
  const { emitQueryLog } = await import("../eventEmitter.js");
  let release;
  send.mock.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const emit = (id, partition = "example.test") =>
    emitQueryLog({ partition, properties: { request_id: id } }, { sql: "private" });

  emit("local", null);
  assert.equal(history.mock.callCount(), 1);
  assert.equal(intervals.mock.callCount(), 0);
  emit("first");
  const drain = intervals.mock.calls[0].arguments[0];
  drain();
  const first = send.mock.calls[0].arguments[1];
  assert.ok(first.signal instanceof AbortSignal);
  assert.doesNotMatch(first.body, /private/);
  assert.equal(JSON.parse(first.body).timestamp, history.mock.calls[1].arguments[0].timestamp);

  emit("second");
  emit("third");
  emit("fourth");
  drain();
  assert.equal(history.mock.callCount(), 5);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(warn.mock.calls[0].arguments, ["query_event_overflow", { dropped: 1 }]);
  release({ ok: true, status: 200 });
  await new Promise(resolve => setImmediate(resolve));
  drain();
  assert.equal(JSON.parse(send.mock.calls[1].arguments[1].body).properties.request_id, "third");
  release({ ok: true, status: 200 });
});
