import { verifyFraiOSToken } from "../utils/workosAuth.js";

export const SITE_MCP_PATH = "/mcp/v1/manage";
export const SITE_MCP_PRM_PATH = `/.well-known/oauth-protected-resource${SITE_MCP_PATH}`;

export const SEMANTIC_MCP_GROUPS = ["identity", "dashboards"];
export const SUPPORTED_SITE_SCOPES = [
  "mcp:manage",
  "mcp:manage:read",
  "mcp:manage:dashboards",
];

const LOOPBACK_ORIGIN_RE =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function sanitizeHeaderParam(value) {
  return String(value || "")
    .replace(/["\\\r\n]/g, " ")
    .replace(/[^\x20-\x7E]/g, "")
    .trim();
}

export function normalizeBaseUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password || parsed.hash) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export function resolvePublicOrigin(req, explicitPublicUrl) {
  const configured = normalizeBaseUrl(
    explicitPublicUrl ||
      process.env.SITE_MCP_PUBLIC_URL ||
      process.env.SYNMETRIX_PUBLIC_URL
  );
  if (configured) return configured;

  // In production, refuse to derive public origin / JWT audience from
  // caller-controlled X-Forwarded-* or Host headers (prevents cross-site token
  // replay when public URL env vars are unset).
  if (process.env.NODE_ENV === "production") {
    return null;
  }

  const proto =
    String(req.headers?.["x-forwarded-proto"] || req.protocol || "https")
      .split(",")[0]
      .trim() || "https";
  const host = String(
    req.headers?.["x-forwarded-host"] || req.headers?.host || "localhost:4000"
  )
    .split(",")[0]
    .trim();
  return `${proto}://${host}`;
}

export function resolveResourceUrl(req, opts = {}) {
  const explicit = normalizeBaseUrl(
    opts.resourceUrl || process.env.SITE_MCP_RESOURCE_URL
  );
  if (explicit) {
    return explicit.endsWith(SITE_MCP_PATH)
      ? explicit
      : `${explicit}${SITE_MCP_PATH}`;
  }
  const origin = resolvePublicOrigin(req, opts.publicUrl);
  if (!origin) return null;
  return origin.endsWith(SITE_MCP_PATH) ? origin : `${origin}${SITE_MCP_PATH}`;
}

export function resolveAuthorizationServerIssuer(opts = {}) {
  const raw =
    opts.oauthIssuer ||
    process.env.FRAIOS_OAUTH_ISSUER ||
    process.env.CXS2_URL ||
    "https://app.fraios.dev";
  return normalizeBaseUrl(raw) || "https://app.fraios.dev";
}

export function buildProtectedResourceMetadata(req, opts = {}) {
  const resource = resolveResourceUrl(req, opts);
  if (!resource) return null;
  const issuer = resolveAuthorizationServerIssuer(opts);
  return {
    resource,
    resource_name: "fraiOS Semantic Layer (Site)",
    resource_documentation: `${issuer}/docs/mcp`,
    authorization_servers: [issuer],
    scopes_supported: [...SUPPORTED_SITE_SCOPES],
    bearer_methods_supported: ["header"],
  };
}

export function parseModeParam(rawMode) {
  if (rawMode == null || String(rawMode).trim() === "") {
    return { ok: true, mode: null };
  }
  const normalized = String(rawMode).trim().toLowerCase();
  if (normalized === "read") return { ok: true, mode: "read" };
  return {
    ok: false,
    error: `Unknown Management MCP mode "${rawMode}". Supported value: read.`,
  };
}

export function parseGroupsParam(rawGroups) {
  if (rawGroups == null || String(rawGroups).trim() === "") {
    return { ok: true, groups: null };
  }
  const valid = new Set(SEMANTIC_MCP_GROUPS);
  const tokens = String(rawGroups)
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return { ok: true, groups: null };

  const out = new Set();
  const unknown = [];
  for (const token of tokens) {
    if (token === "all") {
      for (const g of SEMANTIC_MCP_GROUPS) out.add(g);
    } else if (token === "warm") {
      out.add("identity");
    } else if (valid.has(token)) {
      out.add(token);
    } else {
      unknown.push(token);
    }
  }
  if (unknown.length > 0) {
    return {
      ok: false,
      error: `Unknown Semantic Layer MCP group(s): ${unknown.join(", ")}. Valid groups: ${SEMANTIC_MCP_GROUPS.join(", ")}, warm, all.`,
    };
  }
  return { ok: true, groups: out };
}

export function deriveAdvertisedScope({ readOnly }) {
  return readOnly
    ? "mcp:manage:dashboards mcp:manage:read"
    : "mcp:manage:dashboards";
}

export function buildWwwAuthenticateHeader(req, opts = {}) {
  const directOrigin = resolvePublicOrigin(req, opts.publicUrl);
  const fallbackResource = directOrigin ? null : resolveResourceUrl(req, opts);
  const origin =
    directOrigin ||
    (fallbackResource
      ? fallbackResource.replace(/\/mcp\/v1\/manage$/, "")
      : null);
  const scope = deriveAdvertisedScope({ readOnly: Boolean(opts.readOnly) });
  const parts = ['realm="fraios-site-semantic-mcp"'];
  if (origin) {
    const resourceMetadata = `${origin.replace(/\/mcp\/v1\/manage$/, "")}${SITE_MCP_PRM_PATH}`;
    parts.push(`resource_metadata="${sanitizeHeaderParam(resourceMetadata)}"`);
  }
  parts.push(`scope="${sanitizeHeaderParam(scope)}"`);
  if (opts.error) {
    parts.push(`error="${sanitizeHeaderParam(opts.error)}"`);
    if (opts.errorDescription) {
      parts.push(
        `error_description="${sanitizeHeaderParam(opts.errorDescription)}"`
      );
    }
  }
  return `Bearer ${parts.join(", ")}`;
}

export function isOriginAllowed(origin, opts = {}) {
  if (!origin) return true;
  if (LOOPBACK_ORIGIN_RE.test(origin)) return true;
  const candidates = [
    opts.publicUrl,
    opts.resourceUrl,
    process.env.SITE_MCP_PUBLIC_URL,
    process.env.SYNMETRIX_PUBLIC_URL,
    process.env.SITE_MCP_RESOURCE_URL,
    opts.oauthIssuer,
    process.env.FRAIOS_OAUTH_ISSUER,
    process.env.CXS2_URL,
  ].filter(Boolean);
  for (const raw of candidates) {
    try {
      if (new URL(raw).origin === origin) return true;
    } catch {
      // ignore malformed env URL
    }
  }
  return false;
}

function normalizeAudience(raw) {
  if (typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

function audienceMatches(claimAud, expectedResource) {
  const expected = normalizeAudience(expectedResource);
  if (!expected) return false;
  const values = Array.isArray(claimAud) ? claimAud : claimAud ? [claimAud] : [];
  return values.some((a) => normalizeAudience(a) === expected);
}

/**
 * Authenticate a direct on-prem Semantic Layer `/mcp/v1/manage` request using
 * an OAuth 2.1 Bearer JWT issued by `cxs2` (ES256 verified offline via JWKS on
 * customer sites; HS256 only when explicitly enabled in hosted environments).
 */
export async function authenticateSiteMcpRequest(req, opts = {}) {
  const modeCheck = parseModeParam(req.query?.mode);
  if (!modeCheck.ok) {
    return { ok: false, status: 400, code: -32602, message: modeCheck.error };
  }
  const groupsCheck = parseGroupsParam(req.query?.groups);
  if (!groupsCheck.ok) {
    return { ok: false, status: 400, code: -32602, message: groupsCheck.error };
  }

  const queryReadOnly = modeCheck.mode === "read";
  const authHeader = String(req.headers?.authorization || "").trim();
  const match = /^bearer\s+(.+)$/i.exec(authHeader);
  if (!match || !match[1]?.trim()) {
    return {
      ok: false,
      status: 401,
      code: -32001,
      message: "Missing bearer token",
      wwwAuthenticate: buildWwwAuthenticateHeader(req, {
        ...opts,
        readOnly: queryReadOnly,
      }),
    };
  }
  const rawToken = match[1].trim();

  let payload;
  try {
    payload = await verifyFraiOSToken(rawToken, opts.verifyOptions || {});
  } catch (err) {
    const status = err?.status === 503 ? 503 : 401;
    return {
      ok: false,
      status,
      code: status === 503 ? -32603 : -32001,
      message: err?.message || "Invalid bearer token",
      ...(status === 401
        ? {
            wwwAuthenticate: buildWwwAuthenticateHeader(req, {
              ...opts,
              readOnly: queryReadOnly,
              error: "invalid_token",
              errorDescription: err?.message || "Token verification failed",
            }),
          }
        : {}),
    };
  }

  if (payload.provider !== "mcp-oauth") {
    return {
      ok: false,
      status: 403,
      code: -32003,
      message:
        'Forbidden: /mcp/v1/manage requires an OAuth 2.1 Management MCP token (provider="mcp-oauth")',
    };
  }

  if (typeof payload.exp !== "number") {
    return {
      ok: false,
      status: 401,
      code: -32001,
      message: "Token is missing required exp claim",
      wwwAuthenticate: buildWwwAuthenticateHeader(req, {
        ...opts,
        readOnly: queryReadOnly,
        error: "invalid_token",
        errorDescription: "Token missing exp claim",
      }),
    };
  }

  const accountId = payload.accountId;
  const userId = payload.userId || payload.sub;
  const partition =
    typeof payload.partition === "string" ? payload.partition.trim() : "";
  if (!accountId || !userId) {
    return {
      ok: false,
      status: 401,
      code: -32001,
      message: "Token is missing required accountId or userId claim",
      wwwAuthenticate: buildWwwAuthenticateHeader(req, {
        ...opts,
        readOnly: queryReadOnly,
        error: "invalid_token",
        errorDescription: "Missing accountId or userId claim",
      }),
    };
  }
  if (!partition) {
    return {
      ok: false,
      status: 403,
      code: -32003,
      message: "Forbidden: Token is missing required partition claim",
    };
  }

  const expectedResource = resolveResourceUrl(req, opts);
  if (!expectedResource) {
    return {
      ok: false,
      status: 500,
      code: -32603,
      message:
        "Site MCP resource URL is not configured (set SITE_MCP_PUBLIC_URL, SYNMETRIX_PUBLIC_URL, or SITE_MCP_RESOURCE_URL in production)",
    };
  }
  if (!audienceMatches(payload.aud, expectedResource)) {
    return {
      ok: false,
      status: 401,
      code: -32001,
      message: `Token audience does not match resource ${expectedResource}`,
      wwwAuthenticate: buildWwwAuthenticateHeader(req, {
        ...opts,
        readOnly: queryReadOnly,
        error: "invalid_token",
        errorDescription: "Audience mismatch",
      }),
    };
  }

  const rawScopes =
    typeof payload.scope === "string"
      ? payload.scope.split(/\s+/).filter(Boolean)
      : [];
  const scopeSet = new Set(rawScopes);
  const hasFull = scopeSet.has("mcp:manage");
  const hasDashboards = scopeSet.has("mcp:manage:dashboards");
  const hasRead = scopeSet.has("mcp:manage:read");

  if (!hasFull && !hasDashboards && !hasRead) {
    return {
      ok: false,
      status: 403,
      code: -32003,
      message:
        "Insufficient OAuth scope for Semantic Layer MCP (requires mcp:manage, mcp:manage:dashboards, or mcp:manage:read)",
      wwwAuthenticate: buildWwwAuthenticateHeader(req, {
        ...opts,
        readOnly: queryReadOnly,
        error: "insufficient_scope",
        errorDescription: "Requires mcp:manage:dashboards or mcp:manage",
      }),
    };
  }

  const tokenReadOnly = hasRead || (!hasFull && !hasDashboards);
  const readOnly = tokenReadOnly || queryReadOnly;

  return {
    ok: true,
    auth: {
      rawToken,
      userId: String(userId),
      email: payload.email || null,
      accountId: String(accountId),
      partition,
      siteId: payload.siteId || null,
      provider: payload.provider,
      oauthClientId: payload.oauthClientId || null,
      oauthFamilyId: payload.oauthFamilyId || null,
      scopes: rawScopes,
      audience: expectedResource,
      readOnly,
      allowedGroups: groupsCheck.groups,
      expiresAt: payload.exp * 1000,
    },
  };
}
