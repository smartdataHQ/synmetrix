import express from "express";
import cookieParser from "cookie-parser";

import requestId from "express-request-id";
import requestReceived from "request-received";
import responseTime from "response-time";

import {
  authorizeRpcRequest,
  resolveRpcMethod,
  sanitizeRpcSession,
} from "./src/utils/rpcGuard.js";
import logger from "./src/utils/logger.js";
import signinHandler from "./src/auth/signin.js";
import callbackHandler from "./src/auth/callback.js";
import tokenHandler from "./src/auth/token.js";
import signoutHandler from "./src/auth/signout.js";

const port = parseInt(process.env.PORT, 10) || 3000;
const dev = process.env.NODE_ENV !== "production";
const app = express();

// adds request received hrtime and date symbols to request object
// (which is used by Cabin internally to add `request.timestamp` to logs
app.use(requestReceived);

// adds `X-Response-Time` header to responses
app.use(responseTime());

// adds or re-uses `X-Request-Id` header
app.use(requestId());

app.use(cookieParser());
app.use(express.json({ limit: '50mb' })); // for parsing application/json
app.use(express.urlencoded({ extended: true })); // for parsing application/x-www-form-urlencoded

app.use(logger.middleware);

app.get("/healthz", (req, res) => {
  return res.status(200).json({
    code: "ok",
  });
});

// Auth routes (must be before RPC catch-all)
app.get("/auth/config", (req, res) => {
  res.json({ signupEnabled: process.env.SIGNUP_ENABLED === "true" });
});
app.get("/auth/signin", signinHandler);
app.get("/auth/callback", callbackHandler);
app.get("/auth/token", tokenHandler);
app.post("/auth/signout", signoutHandler);

app.post("/rpc/:method", async (req, res) => {
  const auth = authorizeRpcRequest(req.headers);
  if (!auth.ok) {
    return res.status(auth.status).json({
      code: auth.code,
      message: auth.message,
    });
  }

  const resolved = resolveRpcMethod(req.params.method);
  if (!resolved.ok) {
    return res.status(resolved.status).json({
      code: resolved.code,
      message: resolved.message,
    });
  }

  const session = sanitizeRpcSession(req.body);
  const requestInput = req.body?.input ?? req.body;

  try {
    const module = await import(resolved.moduleUrl);
    if (!module || typeof module.default !== "function") {
      return res.status(404).json({
        code: "method_not_found",
        message: "Method not found",
      });
    }

    const data = await module.default(session, requestInput, req.headers);

    if (data) {
      if (data.error) {
        // handlers may set an explicit numeric status (e.g. 403); default 400
        return res.status(data.status || 400).json(data);
      }

      return res.json(data);
    }

    return res.status(400).json({
      code: "method_has_no_output",
      message: `No output from the method "${resolved.methodName}". Check the script`,
    });
  } catch (err) {
    logger.error(`[rpc/${resolved.methodName}] Unhandled error:`, err);
    return res.status(err?.status || 500).json({
      code: "rpc_internal_error",
      message: "RPC execution failed",
    });
  }
});

app.listen(port);

if (!dev && !process.env.ACTION_SECRET && !process.env.HASURA_ACTION_SECRET) {
  logger.warn(
    "[actions] ACTION_SECRET / HASURA_ACTION_SECRET is unset — configure it and wire x-hasura-action-secret in Hasura metadata to authenticate /rpc/:method calls.",
  );
}

if (dev) {
  logger.log("Development mode: ON");
  logger.log(`Express server is running, go to http://localhost:${port}`);
}
