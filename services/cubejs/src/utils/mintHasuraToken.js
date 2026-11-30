import { SignJWT } from "jose";

import { mintedTokenCache } from "./mintedTokenCache.js";
import { normalizePartition } from "./partitionScope.js";

/**
 * Mint an HS256 Hasura JWT for a given userId (optionally pinned to a
 * partition via `x-hasura-partition` so downstream Actions callbacks to CubeJS
 * preserve active-partition isolation).
 * Ported from services/actions/src/utils/jwt.js with issuer "services:cubejs".
 *
 * @param {string} userId - Internal user ID (UUID)
 * @param {{ partition?: string | null }} [opts]
 * @returns {Promise<string>} Signed JWT string
 */
export async function mintHasuraToken(userId, opts = {}) {
  const {
    JWT_EXPIRES_IN = "15",
    JWT_ALGORITHM = "HS256",
    JWT_CLAIMS_NAMESPACE = "hasura",
    JWT_KEY,
  } = process.env;
  const secret = new TextEncoder().encode(JWT_KEY);
  const partition = normalizePartition(opts?.partition);
  const hasuraClaims = {
    "x-hasura-user-id": userId,
    "x-hasura-allowed-roles": ["user"],
    "x-hasura-default-role": "user",
    ...(partition ? { "x-hasura-partition": partition } : {}),
  };

  return new SignJWT({
    [JWT_CLAIMS_NAMESPACE]: hasuraClaims,
  })
    .setProtectedHeader({ alg: JWT_ALGORITHM })
    .setIssuedAt()
    .setIssuer("services:cubejs")
    .setAudience("services:hasura")
    .setExpirationTime(`${JWT_EXPIRES_IN}m`)
    .setSubject(userId)
    .sign(secret);
}

/**
 * Cached Hasura token for `userId` (and optional active `partition`): reuse a
 * cached, unexpired mint or mint and cache a new one.
 *
 * @param {string} userId
 * @param {{ partition?: string | null }} [opts]
 * @returns {Promise<string>}
 */
export async function hasuraTokenForUser(userId, opts = {}) {
  const partition = normalizePartition(opts?.partition);
  const cacheKey = partition ? `${userId}::${partition}` : userId;
  const cached = mintedTokenCache.get(cacheKey);
  if (cached) return cached;
  const token = await mintHasuraToken(userId, { partition });
  const { exp } = JSON.parse(
    Buffer.from(token.split(".")[1], "base64url").toString()
  );
  mintedTokenCache.set(cacheKey, token, exp);
  return token;
}
