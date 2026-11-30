import jwt from "jsonwebtoken";

import {
  findUser,
  provisionUserFromWorkOS,
  provisionUserFromFraiOS,
} from "./dataSourceHelpers.js";
import { detectTokenType, verifyWorkOSToken, verifyFraiOSToken } from "./workosAuth.js";
import defineUserScope from "./defineUserScope.js";
import { buildAuthorityRevision } from "./buildSecurityContext.js";
import { loadRules } from "./queryRewrite.js";
import {
  extractTokenPartition,
  filterUserByPartition,
  isReadOnlyMcpToken,
  resolveActivePartition,
} from "./partitionScope.js";

/**
 * Checks the authorization of the request and sets the security context.
 * Supports dual-token verification: WorkOS RS256, fraiOS ES256/HS256, and Hasura HS256.
 * Enforces fail-closed active-account partition isolation for fraiOS, WorkOS,
 * and partition-pinned Hasura tokens.
 *
 * @param {Object} req - The request object.
 * @returns {Promise<void>} A promise that resolves when the security context is set.
 */
const checkAuth = async (req) => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    const error = new Error("Provide Hasura Authorization token");
    error.status = 403;
    throw error;
  }

  const dataSourceId = req.headers["x-hasura-datasource-id"];
  const branchId = req.headers["x-hasura-branch-id"];
  const branchVersionId = req.headers["x-hasura-branch-version-id"];

  let authToken;

  if (authHeader.startsWith("Bearer ")) {
    authToken = authHeader.split(" ")[1];
  } else {
    authToken = authHeader;
  }

  if (!authToken) {
    const error = new Error("Provide Hasura Authorization token");
    error.status = 403;
    throw error;
  }

  let userId;
  let verifiedPayload = null;
  const tokenType = detectTokenType(authToken);

  // 099 T086 (FR-091): retain the fraiOS tenant attribution alongside the
  // resolved userId so downstream semantic-event emitters can attribute events
  // to the right tenant, and enforce active-partition isolation below.
  const tokenPayload = { accountId: null, partition: null, tokenType };

  if (tokenType === "workos") {
    // WorkOS RS256 path
    const payload = await verifyWorkOSToken(authToken);
    verifiedPayload = payload;
    const partition = extractTokenPartition(payload);
    if (!partition) {
      const error = new Error("403: Partition claim required");
      error.status = 403;
      throw error;
    }
    userId = await provisionUserFromWorkOS(payload);
    tokenPayload.partition = payload?.partition ?? null;
  } else if (tokenType === "fraios") {
    // fraiOS ES256 / HS256 acting token path
    const payload = await verifyFraiOSToken(authToken);
    verifiedPayload = payload;
    const partition = extractTokenPartition(payload);
    if (!partition) {
      const error = new Error("403: Partition claim required");
      error.status = 403;
      throw error;
    }
    userId = await provisionUserFromFraiOS(payload);
    tokenPayload.accountId = payload?.accountId ?? null;
    tokenPayload.partition = payload?.partition ?? null;
  } else {
    // Hasura HS256 path (native UI tokens or proxy-minted partition-pinned tokens)
    const {
      JWT_KEY,
      JWT_ALGORITHM = "HS256",
      JWT_CLAIMS_NAMESPACE = "hasura",
    } = process.env;
    let jwtDecoded;
    try {
      jwtDecoded = jwt.verify(authToken, JWT_KEY, {
        algorithms: [JWT_ALGORITHM],
      });
    } catch (err) {
      throw err;
    }

    verifiedPayload = jwtDecoded;
    const nsClaims = jwtDecoded?.[JWT_CLAIMS_NAMESPACE] || jwtDecoded?.hasura;
    userId = nsClaims?.["x-hasura-user-id"];
    tokenPayload.accountId = jwtDecoded?.accountId ?? null;
    tokenPayload.partition = extractTokenPartition(
      jwtDecoded,
      JWT_CLAIMS_NAMESPACE,
    );
  }

  if (!dataSourceId) {
    // Never echo the request headers: they carry the bearer token.
    const error = new Error("400: No x-hasura-datasource-id provided");
    error.status = 400;
    throw error;
  }

  // The scope and the rules are independent reads: fetch them together.
  const rulesRead = loadRules();
  rulesRead.catch(() => {});
  let user = await findUser({ userId, includeModelCode: false });

  if (!user.dataSources?.length || !user.members?.length) {
    const error = new Error(`404: user "${userId}" not found`);
    error.status = 404;
    throw error;
  }

  const resolveScopedUserScope = (resolvedUser) => {
    const partitionScope = resolveActivePartition({
      members: resolvedUser.members,
      tokenType,
      payload: verifiedPayload,
    });

    if (partitionScope.enforced) {
      if (partitionScope.missingPartition) {
        const error = new Error("403: Partition claim required");
        error.status = 403;
        throw error;
      }
      if (partitionScope.teamIds.size === 0) {
        const error = new Error(
          "403: Caller's partition matches no authorized teams",
        );
        error.status = 403;
        throw error;
      }
    }

    const scoped = filterUserByPartition(resolvedUser, partitionScope);

    if (
      partitionScope.enforced &&
      !scoped.dataSources.some((ds) => ds.id === dataSourceId) &&
      resolvedUser.dataSources.some((ds) => ds.id === dataSourceId)
    ) {
      const error = new Error(
        `403: Datasource "${dataSourceId}" is outside the active partition`,
      );
      error.status = 403;
      throw error;
    }

    const scope = defineUserScope(
      scoped.dataSources,
      scoped.members,
      dataSourceId,
      branchId,
      branchVersionId,
    );
    return { userScope: scope, partitionScope };
  };

  let userScope;
  let partitionScope;
  try {
    ({ userScope, partitionScope } = resolveScopedUserScope(user));
  } catch (err) {
    if (err.status === 404 && (dataSourceId || branchId || branchVersionId)) {
      user = await findUser({ userId, includeModelCode: false });
      ({ userScope, partitionScope } = resolveScopedUserScope(user));
    } else {
      throw err;
    }
  }

  req.securityContext = {
    authToken,
    userId,
    userScope,
    tokenPayload,
    readOnlyMcp: isReadOnlyMcpToken(verifiedPayload),
    allowedTeamIds: partitionScope.enforced ? [...partitionScope.teamIds] : null,
    queryRules: await rulesRead,
  };
  req.securityContext.authorityRevision = buildAuthorityRevision(
    req.securityContext,
    req.securityContext.queryRules,
  );
};

const checkAuthMiddleware = async (req, _, next) => {
  try {
    await checkAuth(req);
    next();
  } catch (err) {
    next(err);
  }
};

export { checkAuth };
export default checkAuthMiddleware;
