import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import yaml from "js-yaml";

import { resolveRpcMethod } from "../../utils/rpcGuard.js";

test("stale save_logs webhooks acknowledge without processing any backlog", async () => {
  const route = resolveRpcMethod("save_logs");
  assert.equal(route.ok, true);
  const { default: saveLogs } = await import(route.moduleUrl);
  assert.deepEqual(await saveLogs(), { retired: true });
});

test("Hasura no longer schedules the legacy log reader", () => {
  const triggers = yaml.load(readFileSync(
    new URL("../../../../hasura/metadata/cron_triggers.yaml", import.meta.url), "utf8",
  ));
  assert.ok(triggers.every(t => t.name !== "save_logs" && !t.webhook.endsWith("/rpc/save_logs")));
});
