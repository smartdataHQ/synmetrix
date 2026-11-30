import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  authorizeRpcRequest,
  loadAllowedRpcMethods,
  resolveRpcMethod,
  sanitizeRpcSession,
} from "../rpcGuard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("actions /rpc/:method guard (path traversal & secret auth)", () => {
  it("loads only top-level .js RPC handlers (excludes __tests__)", () => {
    const allowed = loadAllowedRpcMethods();
    assert.ok(allowed.has("checkConnection"));
    assert.ok(allowed.has("profileTable"));
    assert.ok(allowed.has("reconcileDefaultModels"));
    assert.ok(!allowed.has("__tests__"));
  });

  it("resolves legitimate snake/kebab/camel RPC names inside src/rpc/", () => {
    for (const [input, expectedName] of [
      ["check_connection", "checkConnection"],
      ["profileTable", "profileTable"],
      ["reconcile-default-models", "reconcileDefaultModels"],
      ["update_team_settings", "updateTeamSettings"],
    ]) {
      const res = resolveRpcMethod(input);
      assert.equal(res.ok, true, `Expected ${input} to resolve`);
      assert.equal(res.methodName, expectedName);
      assert.ok(
        res.resolvedPath.endsWith(path.join("src", "rpc", `${expectedName}.js`)),
      );
    }
  });

  it("BLOCKS path traversal, encoded slashes, dots, and unknown methods", () => {
    for (const bad of [
      "../../index",
      "../auth/token",
      "..%2F..%2Findex",
      "../utils/graphql",
      "foo/bar",
      "foo\\bar",
      "__tests__/teamAuthz",
      "checkConnection.js",
      ".env",
      "",
      null,
      123,
    ]) {
      const res = resolveRpcMethod(bad);
      assert.equal(res.ok, false, `Expected ${String(bad)} to be rejected`);
      assert.equal(res.status, 400);
    }

    const unknown = resolveRpcMethod("nonexistent_rpc_method");
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 404);
    // Must not leak internal module path in error message
    assert.doesNotMatch(unknown.message, /src\/rpc/);
  });

  it("enforces ACTION_SECRET / HASURA_ACTION_SECRET when configured and accepts cron secret", () => {
    // Unconfigured: backward-compatible passthrough
    assert.deepEqual(authorizeRpcRequest({}, {}), { ok: true, enforced: false });

    const env = {
      ACTION_SECRET: "super-secret-action-token",
      ACTIONS_CRON_SECRET: "super-secret-cron-token",
    };

    // Missing or wrong secret -> 401
    assert.equal(authorizeRpcRequest({}, env).ok, false);
    assert.equal(authorizeRpcRequest({}, env).status, 401);
    assert.equal(
      authorizeRpcRequest({ "x-hasura-action-secret": "wrong" }, env).status,
      401,
    );

    // Matching x-hasura-action-secret or x-action-secret -> ok
    assert.deepEqual(
      authorizeRpcRequest(
        { "x-hasura-action-secret": "super-secret-action-token" },
        env,
      ),
      { ok: true, enforced: true },
    );
    assert.deepEqual(
      authorizeRpcRequest(
        { "x-action-secret": "super-secret-action-token" },
        env,
      ),
      { ok: true, enforced: true },
    );

    // Matching x-actions-cron-secret -> ok
    assert.deepEqual(
      authorizeRpcRequest(
        { "x-actions-cron-secret": "super-secret-cron-token" },
        env,
      ),
      { ok: true, enforced: true },
    );

    // HASURA_ACTION_SECRET alias also supported
    assert.equal(
      authorizeRpcRequest(
        { "x-hasura-action-secret": "alias-secret" },
        { HASURA_ACTION_SECRET: "alias-secret" },
      ).ok,
      true,
    );

    // Explicit ACTION_SECRET_ENFORCED=false allows zero-downtime secret staging
    assert.deepEqual(
      authorizeRpcRequest({}, { ...env, ACTION_SECRET_ENFORCED: "false" }),
      { ok: true, enforced: false },
    );
  });

  it("wires ACTION_SECRET / ACTIONS_CRON_SECRET headers on every Hasura action, event trigger, and cron trigger", (t) => {
    const metadataDir = path.resolve(__dirname, "../../../../hasura/metadata");
    if (!fs.existsSync(metadataDir)) {
      t.skip("Hasura metadata outside isolated actions container build context");
      return;
    }

    const actionsText = fs.readFileSync(
      path.join(metadataDir, "actions.yaml"),
      "utf8",
    );
    const actionHandlers = [
      ...actionsText.matchAll(/handler:\s+'\{\{ACTIONS_URL\}\}\/rpc\/[^']+'/g),
    ];
    const actionSecrets = [
      ...actionsText.matchAll(
        /name:\s+x-hasura-action-secret\n\s+value_from_env:\s+ACTION_SECRET/g,
      ),
    ];
    assert.ok(actionHandlers.length > 0);
    assert.equal(
      actionSecrets.length,
      actionHandlers.length,
      "Every Hasura action handler must send x-hasura-action-secret from ACTION_SECRET",
    );

    const tablesText = fs.readFileSync(
      path.join(metadataDir, "tables.yaml"),
      "utf8",
    );
    const triggerWebhooks = [
      ...tablesText.matchAll(/webhook:\s+'\{\{ACTIONS_URL\}\}\/rpc\/[^']+'/g),
    ];
    const triggerSecrets = [
      ...tablesText.matchAll(
        /name:\s+x-hasura-action-secret\n\s+value_from_env:\s+ACTION_SECRET/g,
      ),
    ];
    assert.ok(triggerWebhooks.length > 0);
    assert.equal(
      triggerSecrets.length,
      triggerWebhooks.length,
      "Every Hasura event trigger webhook must send x-hasura-action-secret from ACTION_SECRET",
    );

    const cronText = fs.readFileSync(
      path.join(metadataDir, "cron_triggers.yaml"),
      "utf8",
    );
    const cronWebhooks = [
      ...cronText.matchAll(/webhook:\s+'\{\{ACTIONS_URL\}\}\/rpc\/[^']+'/g),
    ];
    const cronSecrets = [
      ...cronText.matchAll(
        /name:\s+x-actions-cron-secret\n\s+value_from_env:\s+ACTIONS_CRON_SECRET/g,
      ),
    ];
    assert.ok(cronWebhooks.length > 0);
    assert.equal(
      cronSecrets.length,
      cronWebhooks.length,
      "Every Hasura cron trigger webhook must send x-actions-cron-secret from ACTIONS_CRON_SECRET",
    );
  });

  it("createCronTaskByAlert attaches x-actions-cron-secret to dynamic alert and report cron triggers", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../rpc/createCronTaskByAlert.js"),
      "utf8",
    );
    assert.match(src, /name:\s*"x-actions-cron-secret"/);
    assert.match(src, /value_from_env:\s*"ACTIONS_CRON_SECRET"/);
    assert.equal(
      (src.match(/headers:\s*CRON_TRIGGER_HEADERS/g) || []).length,
      2,
      "Both alert and report dynamic cron triggers must attach CRON_TRIGGER_HEADERS",
    );
  });

  it("sanitizeRpcSession normalizes non-object session_variables safely", () => {
    assert.deepEqual(sanitizeRpcSession(null), {});
    assert.deepEqual(sanitizeRpcSession({}), {});
    assert.deepEqual(sanitizeRpcSession({ session_variables: ["bad"] }), {});
    assert.deepEqual(sanitizeRpcSession({ session_variables: "bad" }), {});
    assert.deepEqual(
      sanitizeRpcSession({ session_variables: { "x-hasura-user-id": "u1" } }),
      { "x-hasura-user-id": "u1" },
    );
  });
});
