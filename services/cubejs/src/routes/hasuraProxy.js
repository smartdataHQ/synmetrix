import express from "express";
import jwt from "jsonwebtoken";
import { createProxyMiddleware } from "http-proxy-middleware";

import {
  detectTokenType,
  verifyWorkOSToken,
  verifyFraiOSToken,
} from "../utils/workosAuth.js";
import {
  findUser,
  provisionUserFromWorkOS,
  provisionUserFromFraiOS,
} from "../utils/dataSourceHelpers.js";
import { hasuraTokenForUser } from "../utils/mintHasuraToken.js";
import {
  extractTokenPartition,
  filterUserByPartition,
  requiresPartitionIsolation,
  resolveActivePartition,
} from "../utils/partitionScope.js";
import {
  enforceGraphQLPartition,
  GraphQLPartitionError,
} from "../utils/graphqlPartitionGuard.js";

// Shared auth path with checkAuth.js — no code duplication.
// provisionUserFromWorkOS() manages workosSubCache + inflightProvisions internally.
// Team lookup uses CubeJS _eq semantics (see research.md R7).

const MAX_GRAPHQL_BODY_BYTES = 50 * 1024 * 1024; // 50MB (matches index.js)

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "object") return req.body;
    if (typeof req.body === "string") {
      try {
        return JSON.parse(req.body);
      } catch {
        throw new GraphQLPartitionError(400, "Invalid JSON request body");
      }
    }
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_GRAPHQL_BODY_BYTES) {
      throw new GraphQLPartitionError(413, "GraphQL request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw new GraphQLPartitionError(400, "Empty GraphQL request body");
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new GraphQLPartitionError(400, "Invalid JSON request body");
  }
}

function decodeJwtPayloadUnsafe(token) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Factory function to create the Hasura auth proxy middleware.
 * Must be mounted BEFORE body parsers in index.js (raw body passthrough for
 * legacy Hasura UI tokens; full AST partition enforcement for fraiOS, WorkOS,
 * and partition-pinned tokens).
 *
 * @param {{
 *   hasuraEndpoint?: string,
 *   fetchImpl?: typeof fetch,
 *   lookupOwnership?: Function,
 * }} config
 * @returns {express.Router}
 */
export default function createHasuraProxy(config = {}) {
  // HASURA_ENDPOINT may include a path (e.g., "http://hasura:8080/v1/graphql").
  // Extract just the origin since the proxy preserves the request path.
  const rawEndpoint =
    config.hasuraEndpoint || process.env.HASURA_ENDPOINT || "http://hasura:8080";
  const hasuraOrigin = new URL(rawEndpoint).origin;
  const doFetch = config.fetchImpl || globalThis.fetch;

  const router = express.Router();

  // --- Proxy middleware (http-proxy-middleware) for legacy unscoped Hasura tokens + WS ---
  const proxy = createProxyMiddleware({
    target: hasuraOrigin,
    changeOrigin: true,
    ws: true,
    // Don't let http-proxy-middleware handle errors with HTML
    selfHandleResponse: false,
    on: {
      proxyReq: (proxyReq) => {
        // Strip all x-hasura-* headers (security boundary — R9)
        const headerNames = proxyReq.getHeaderNames
          ? proxyReq.getHeaderNames()
          : Object.keys(proxyReq.getHeaders?.() || {});
        for (const name of headerNames) {
          if (/^x-hasura-/i.test(name)) {
            proxyReq.removeHeader(name);
          }
        }
      },
      error: (err, req, res) => {
        // Hasura unreachable → 502 JSON (R10)
        if (res && typeof res.writeHead === "function" && !res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "GraphQL service unavailable" }));
        }
      },
    },
  });

  async function forwardPartitionScopedGraphQL(req, res, {
    userId,
    tokenType,
    payload,
    hasuraToken,
  }) {
    if (req.method !== "POST") {
      return res.status(405).json({
        error: "POST is required for partition-scoped GraphQL requests",
      });
    }

    const user = await findUser({ userId, includeModelCode: false });
    const partitionScope = resolveActivePartition({
      members: user.members,
      tokenType,
      payload,
    });
    if (partitionScope.missingPartition) {
      return res.status(403).json({ error: "Partition claim required" });
    }
    if (partitionScope.teamIds.size === 0) {
      return res.status(403).json({
        error: "Caller's partition matches no authorized teams",
      });
    }

    const scoped = filterUserByPartition(user, partitionScope);
    const allowedTeamIds = partitionScope.teamIds;
    const allowedDatasourceIds = new Set(
      scoped.dataSources.map((ds) => ds.id).filter(Boolean),
    );
    const allowedBranchIds = new Set(
      scoped.dataSources
        .flatMap((ds) => (ds.branches || []).map((b) => b.id))
        .filter(Boolean),
    );

    const parsedBody = await readJsonBody(req);
    const rewrittenBody = await enforceGraphQLPartition(parsedBody, {
      userId,
      allowedTeamIds,
      allowedDatasourceIds,
      allowedBranchIds,
      ...(config.lookupOwnership
        ? { lookupOwnership: config.lookupOwnership }
        : {}),
    });

    const targetToken =
      hasuraToken ||
      (await hasuraTokenForUser(userId, {
        partition: partitionScope.partition,
      }));

    // Build clean upstream headers — strip ALL x-hasura-* headers (R9)
    const upstreamHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${targetToken}`,
    };
    for (const safeName of ["accept", "x-request-id", "traceparent"]) {
      const val = req.headers?.[safeName];
      if (typeof val === "string" && val.length > 0) {
        upstreamHeaders[safeName] = val;
      }
    }

    let upstreamRes;
    try {
      const targetUrl = `${hasuraOrigin}${req.originalUrl || req.url}`;
      upstreamRes = await doFetch(targetUrl, {
        method: "POST",
        headers: upstreamHeaders,
        body: JSON.stringify(rewrittenBody),
      });
    } catch {
      return res.status(502).json({ error: "GraphQL service unavailable" });
    }

    const contentType =
      upstreamRes.headers?.get?.("content-type") || "application/json";
    const responseText = await upstreamRes.text();
    res.status(upstreamRes.status).set("Content-Type", contentType).send(responseText);
    return undefined;
  }

  // --- Auth + Partition Enforcement middleware ---
  async function authMiddleware(req, res, next) {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return res
          .status(401)
          .json({ error: "Authorization header required" });
      }

      const token = authHeader.slice(7);

      // Malformed token guard (R11): verify 3 dot-separated segments
      if (token.split(".").length !== 3) {
        return res.status(401).json({ error: "Invalid token format" });
      }

      const tokenType = detectTokenType(token);

      if (tokenType === "workos" || tokenType === "fraios") {
        // WorkOS RS256 or fraiOS ES256/HS256 → verify, require partition, provision, enforce AST guard
        let payload;
        let userId;
        if (tokenType === "workos") {
          payload = await verifyWorkOSToken(token);
          if (!extractTokenPartition(payload)) {
            return res.status(403).json({ error: "Partition claim required" });
          }
          userId = await provisionUserFromWorkOS(payload);
        } else {
          payload = await verifyFraiOSToken(token);
          if (!extractTokenPartition(payload)) {
            return res.status(403).json({ error: "Partition claim required" });
          }
          userId = await provisionUserFromFraiOS(payload);
        }

        return await forwardPartitionScopedGraphQL(req, res, {
          userId,
          tokenType,
          payload,
          hasuraToken: null,
        });
      }

      // HS256 Hasura token: if it carries a partition or accountId claim (e.g.,
      // a partition-pinned Hasura token minted by this proxy), enforce partition
      // isolation here too so replaying it cannot escape the active partition.
      const unverified = decodeJwtPayloadUnsafe(token);
      if (requiresPartitionIsolation({ tokenType: "hasura", payload: unverified })) {
        const {
          JWT_KEY,
          JWT_ALGORITHM = "HS256",
          JWT_CLAIMS_NAMESPACE = "hasura",
        } = process.env;
        let verifiedPayload;
        try {
          verifiedPayload = jwt.verify(token, JWT_KEY, {
            algorithms: [JWT_ALGORITHM],
          });
        } catch (err) {
          const error = new Error(err?.message || "Token verification failed");
          error.status = 403;
          throw error;
        }
        const nsClaims =
          verifiedPayload?.[JWT_CLAIMS_NAMESPACE] || verifiedPayload?.hasura;
        const userId = nsClaims?.["x-hasura-user-id"] || verifiedPayload?.sub;
        if (!userId) {
          return res.status(403).json({ error: "Token verification failed" });
        }
        return await forwardPartitionScopedGraphQL(req, res, {
          userId,
          tokenType: "hasura",
          payload: verifiedPayload,
          hasuraToken: token,
        });
      }

      // Legacy unscoped Hasura HS256 UI tokens pass through unchanged
      return next();
    } catch (err) {
      if (err instanceof GraphQLPartitionError) {
        return res.status(err.status).json({ error: err.message });
      }

      // Map errors to JSON responses (R10)
      const status = err.status || 500;
      let message;

      if (status === 403) {
        if (
          err.message?.includes("expired") ||
          err.message?.includes("TokenExpiredError")
        ) {
          message = "Token expired";
        } else {
          message = "Token verification failed";
        }
      } else if (status === 503) {
        message = "Authentication service unavailable";
      } else {
        message = "Authentication failed";
      }

      return res.status(status).json({ error: message });
    }
  }

  // Mount auth + proxy on /v1/graphql only
  router.all("/v1/graphql", authMiddleware, proxy);

  // Expose proxy for WebSocket upgrade handler
  router.proxy = proxy;

  return router;
}
