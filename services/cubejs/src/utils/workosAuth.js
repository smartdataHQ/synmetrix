import * as jose from "jose";

const { WORKOS_CLIENT_ID, WORKOS_API_KEY, WORKOS_ISSUER } = process.env;

// JWKS endpoint: use custom issuer if provided, otherwise default WorkOS URL
const jwksBaseUrl = WORKOS_ISSUER || "https://api.workos.com";
const JWKS_URL = new URL(`/sso/jwks/${WORKOS_CLIENT_ID}`, jwksBaseUrl);
// WorkOS issuer format: {baseUrl}/user_management/{clientId}
const issuer = WORKOS_ISSUER
  ? `${WORKOS_ISSUER}/user_management/${WORKOS_CLIENT_ID}`
  : `https://api.workos.com/user_management/${WORKOS_CLIENT_ID}`;

// jose handles key caching, rotation, and cooldown automatically
const jwks = jose.createRemoteJWKSet(JWKS_URL);

// Cached remote ES256 JWKS sets keyed by URL for offline FraiOS site-token verification
const fraiosJwksCache = new Map();

function resolveFraiosJwksUrl(explicitUrl) {
  if (explicitUrl) return explicitUrl;
  if (process.env.FRAIOS_JWKS_URL?.trim()) {
    return process.env.FRAIOS_JWKS_URL.trim();
  }
  const base = (
    process.env.FRAIOS_OAUTH_ISSUER ||
    process.env.CXS2_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  if (!base) return null;
  return `${base}/api/v1/auth/jwks`;
}

function getFraiosRemoteJwks(jwksUrl) {
  let cached = fraiosJwksCache.get(jwksUrl);
  if (!cached) {
    cached = jose.createRemoteJWKSet(new URL(jwksUrl));
    fraiosJwksCache.set(jwksUrl, cached);
  }
  return cached;
}

/**
 * Detect token type by decoding the JWT header without verification.
 * @param {string} token - Raw JWT string
 * @returns {"workos" | "fraios" | "hasura"} Token type
 */
export function detectTokenType(token) {
  try {
    const header = jose.decodeProtectedHeader(token);
    if (header.alg === "RS256") return "workos";
    if (header.alg === "ES256") return "fraios";

    // HS256 (hosted) — distinguish fraiOS from Hasura by payload claims
    const parts = token.split(".");
    if (parts.length === 3) {
      const payload = JSON.parse(
        Buffer.from(parts[1], "base64url").toString()
      );
      if (payload.accountId) return "fraios";
    }
    return "hasura";
  } catch {
    return "hasura";
  }
}

/**
 * Verify a WorkOS RS256 JWT using the JWKS endpoint.
 * @param {string} token - Raw JWT string
 * @returns {Promise<Object>} Decoded JWT payload
 * @throws {Error} With `status` property (403 for auth errors, 503 for JWKS failures)
 */
export async function verifyWorkOSToken(token) {
  try {
    const { payload } = await jose.jwtVerify(token, jwks, {
      algorithms: ["RS256"],
      issuer,
    });
    return payload;
  } catch (err) {
    const error = new Error(err.message);

    if (err.code === "ERR_JWT_EXPIRED") {
      error.message = "TokenExpiredError: jwt expired";
      error.status = 403;
    } else if (
      err.code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" ||
      err.code === "ERR_JWT_CLAIM_VALIDATION_FAILED"
    ) {
      error.message = "JsonWebTokenError: invalid signature";
      error.status = 403;
    } else if (err.code === "ERR_JWKS_NO_MATCHING_KEY") {
      // Key mismatch — token's kid doesn't match any JWKS key
      error.message = "JsonWebTokenError: invalid signature";
      error.status = 403;
    } else if (
      err.message.includes("fetch") ||
      err.message.includes("ECONNREFUSED") ||
      err.message.includes("network")
    ) {
      error.message = "503: Unable to verify token";
      error.status = 503;
    } else {
      error.message = `JsonWebTokenError: ${err.message}`;
      error.status = 403;
    }

    throw error;
  }
}

/**
 * Verify a fraiOS JWT — supporting BOTH:
 * - ES256 site-authority tokens verified offline against cxs2's `/api/v1/auth/jwks`
 *   (zero shared secret on customer sites; enforces `exp` and optional `siteId`)
 * - HS256 hosted tokens verified against `TOKEN_SECRET` (refused when
 *   `FRAIOS_REQUIRE_ES256=true` or when `TOKEN_SECRET` is unset).
 *
 * @param {string} token - Raw JWT string
 * @param {object} [opts] - Optional overrides (primarily for testing / explicit site binding)
 * @param {Function} [opts.jwks] - Custom jose key resolver for ES256 verification
 * @param {string} [opts.jwksUrl] - Explicit JWKS URL override
 * @param {string} [opts.siteId] - Expected siteId claim on ES256 tokens
 * @param {boolean} [opts.requireEs256] - Refuse HS256 tokens when true
 * @returns {Promise<Object>} Decoded JWT payload
 * @throws {Error} With `status` property (403 for auth errors, 503 for config/JWKS failures)
 */
export async function verifyFraiOSToken(token, opts = {}) {
  let header;
  try {
    header = jose.decodeProtectedHeader(token);
  } catch (err) {
    const error = new Error(`JsonWebTokenError: ${err?.message || "malformed token"}`);
    error.status = 403;
    throw error;
  }

  const requireEs256 =
    opts.requireEs256 ??
    String(process.env.FRAIOS_REQUIRE_ES256 || "").toLowerCase() === "true";

  if (header.alg === "ES256") {
    let keyResolver = opts.jwks;
    if (!keyResolver) {
      const jwksUrl = resolveFraiosJwksUrl(opts.jwksUrl);
      if (!jwksUrl) {
        const error = new Error(
          "503: FRAIOS_JWKS_URL (or FRAIOS_OAUTH_ISSUER / CXS2_URL) not configured for ES256 verification"
        );
        error.status = 503;
        throw error;
      }
      keyResolver = getFraiosRemoteJwks(jwksUrl);
    }

    try {
      const { payload } = await jose.jwtVerify(token, keyResolver, {
        algorithms: ["ES256"],
        requiredClaims: ["exp"],
      });
      const expectedSiteId =
        opts.siteId ??
        (process.env.FRAIOS_SITE_ID || process.env.SITE_ID || "").trim();
      if (expectedSiteId && payload.siteId !== expectedSiteId) {
        const error = new Error(
          "JsonWebTokenError: siteId claim does not match this site"
        );
        error.status = 403;
        throw error;
      }
      return payload;
    } catch (err) {
      if (err.status) throw err;
      const error = new Error(err.message);
      if (err.code === "ERR_JWT_EXPIRED") {
        error.message = "TokenExpiredError: jwt expired";
        error.status = 403;
      } else if (
        err.code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" ||
        err.code === "ERR_JWT_CLAIM_VALIDATION_FAILED" ||
        err.code === "ERR_JWKS_NO_MATCHING_KEY"
      ) {
        error.message = `JsonWebTokenError: ${err.message}`;
        error.status = 403;
      } else if (
        String(err.message || "").includes("fetch") ||
        String(err.message || "").includes("ECONNREFUSED") ||
        String(err.message || "").includes("network")
      ) {
        error.message = "503: Unable to verify ES256 token via JWKS";
        error.status = 503;
      } else {
        error.message = `JsonWebTokenError: ${err.message}`;
        error.status = 403;
      }
      throw error;
    }
  }

  if (header.alg !== "HS256") {
    const error = new Error(
      `JsonWebTokenError: unsupported algorithm "${header.alg || "unknown"}"`
    );
    error.status = 403;
    throw error;
  }

  if (requireEs256) {
    const error = new Error(
      "JsonWebTokenError: HS256 tokens are rejected on ES256-only sites"
    );
    error.status = 403;
    throw error;
  }

  const tokenSecret = process.env.TOKEN_SECRET;
  if (!tokenSecret) {
    const error = new Error("503: TOKEN_SECRET not configured");
    error.status = 503;
    throw error;
  }

  const secret = new TextEncoder().encode(tokenSecret);

  try {
    const { payload } = await jose.jwtVerify(token, secret, {
      algorithms: ["HS256"],
    });
    return payload;
  } catch (err) {
    const error = new Error(err.message);

    if (err.code === "ERR_JWT_EXPIRED") {
      error.message = "TokenExpiredError: jwt expired";
      error.status = 403;
    } else if (
      err.code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" ||
      err.code === "ERR_JWT_CLAIM_VALIDATION_FAILED"
    ) {
      error.message = "JsonWebTokenError: invalid signature";
      error.status = 403;
    } else {
      error.message = `JsonWebTokenError: ${err.message}`;
      error.status = 403;
    }

    throw error;
  }
}

/**
 * Fetch a WorkOS user profile by their WorkOS user ID.
 * @param {string} workosUserId - WorkOS user ID (e.g., "user_01KEC615...")
 * @returns {Promise<{email: string, firstName: string|null, lastName: string|null, profilePictureUrl: string|null}>}
 * @throws {Error} With `status` property (404, 503)
 */
export async function fetchWorkOSUserProfile(workosUserId) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(
      `https://api.workos.com/user_management/users/${workosUserId}`,
      {
        headers: {
          Authorization: `Bearer ${WORKOS_API_KEY}`,
        },
        signal: controller.signal,
      }
    );

    if (!res.ok) {
      const error = new Error(
        res.status === 404
          ? `404: WorkOS user "${workosUserId}" not found`
          : `503: Unable to provision user`
      );
      error.status = res.status === 404 ? 404 : 503;
      throw error;
    }

    const data = await res.json();
    const firstName = data.first_name || data.firstName || null;
    const lastName = data.last_name || data.lastName || null;

    return {
      email: data.email,
      firstName,
      lastName,
      profilePictureUrl:
        data.profile_picture_url || data.profilePictureUrl || null,
    };
  } catch (err) {
    if (err.status) throw err; // Already has status property

    const error = new Error("503: Unable to provision user");
    error.status = 503;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
