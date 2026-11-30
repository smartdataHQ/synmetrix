import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import {
  authorizeRpcRequest,
  loadAllowedRpcMethods,
  resolveRpcMethod,
  sanitizeRpcSession,
} from "../rpcGuard.js";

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
