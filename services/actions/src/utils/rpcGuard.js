import { timingSafeEqual } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import hyphensToCamelCase from "./hyphensToCamelCase.js";

export const SAFE_RPC_METHOD_RE = /^[a-zA-Z0-9_-]+$/;

const DEFAULT_RPC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../rpc",
);

let cachedAllowedMethods = null;

function timingSafeEqualsString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Load the allowlist of top-level `.js` RPC handler base names from `src/rpc/`.
 * Excludes subdirectories (e.g. `__tests__`) and non-JS files.
 */
export function loadAllowedRpcMethods(rpcDir = DEFAULT_RPC_DIR) {
  if (rpcDir === DEFAULT_RPC_DIR && cachedAllowedMethods) {
    return cachedAllowedMethods;
  }
  const entries = readdirSync(rpcDir, { withFileTypes: true });
  const allowed = new Set();
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".js")) {
      allowed.add(entry.name.slice(0, -3));
    }
  }
  if (rpcDir === DEFAULT_RPC_DIR) {
    cachedAllowedMethods = allowed;
  }
  return allowed;
}

/**
 * Resolve an incoming `/rpc/:method` parameter against a strict syntax check,
 * explicit directory allowlist, and resolved-path containment check.
 */
export function resolveRpcMethod(rawMethod, opts = {}) {
  const rpcDir = path.resolve(opts.rpcDir || DEFAULT_RPC_DIR);
  if (typeof rawMethod !== "string" || !SAFE_RPC_METHOD_RE.test(rawMethod)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_method",
      message: "Invalid RPC method name",
    };
  }

  const camelName = hyphensToCamelCase(rawMethod);
  const allowed = opts.allowedMethods || loadAllowedRpcMethods(rpcDir);
  if (!allowed.has(camelName)) {
    return {
      ok: false,
      status: 404,
      code: "method_not_found",
      message: "Method not found",
    };
  }

  const resolvedPath = path.resolve(rpcDir, `${camelName}.js`);
  if (!resolvedPath.startsWith(`${rpcDir}${path.sep}`)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_method",
      message: "Invalid RPC method name",
    };
  }

  return {
    ok: true,
    methodName: camelName,
    resolvedPath,
    moduleUrl: pathToFileURL(resolvedPath).href,
  };
}

/**
 * Gate `/rpc/:method` with `ACTION_SECRET` / `HASURA_ACTION_SECRET` (or
 * `ACTIONS_CRON_SECRET` for scheduled cron triggers) when configured in env.
 *
 * Keeps existing Hasura Action/Trigger deployments functional when no action
 * secret env var is configured yet, while enforcing constant-time verification
 * as soon as `ACTION_SECRET` or `HASURA_ACTION_SECRET` is set.
 */
export function authorizeRpcRequest(reqHeaders = {}, env = process.env) {
  if (env.ACTION_SECRET_ENFORCED === "false") {
    return { ok: true, enforced: false };
  }

  const expectedActionSecret =
    env.ACTION_SECRET || env.HASURA_ACTION_SECRET || "";
  if (!expectedActionSecret) {
    return { ok: true, enforced: false };
  }

  const headers = reqHeaders || {};
  const providedActionSecret =
    headers["x-hasura-action-secret"] ?? headers["x-action-secret"];
  if (
    typeof providedActionSecret === "string" &&
    timingSafeEqualsString(providedActionSecret, expectedActionSecret)
  ) {
    return { ok: true, enforced: true };
  }

  const expectedCronSecret = env.ACTIONS_CRON_SECRET || "";
  const providedCronSecret = headers["x-actions-cron-secret"];
  if (
    expectedCronSecret &&
    typeof providedCronSecret === "string" &&
    timingSafeEqualsString(providedCronSecret, expectedCronSecret)
  ) {
    return { ok: true, enforced: true };
  }

  return {
    ok: false,
    status: 401,
    code: "unauthorized",
    message: "Valid action secret required",
  };
}

/**
 * Normalize `session_variables` from the RPC body so handlers always receive
 * a plain object (never arrays, primitives, or undefined).
 */
export function sanitizeRpcSession(body) {
  const raw = body?.session_variables;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw;
}
