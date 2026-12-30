import {
  findSqlCredentials,
  findUser,
  provisionUserFromWorkOS,
  provisionUserFromFraiOS,
} from "./dataSourceHelpers.js";
import {
  detectTokenType,
  verifyWorkOSToken,
  verifyFraiOSToken,
} from "./workosAuth.js";

import buildSecurityContext from "./buildSecurityContext.js";
import defineUserScope, { getDataSourceAccessList } from "./defineUserScope.js";
import { emitQueryEvent } from "./eventEmitter.js";
import {
  authenticateAudvitadSql,
  isAudvitadSqlLogin,
} from "./audvitadSqlAuth.js";
import {
  extractTokenPartition,
  filterUserByPartition,
  resolveActivePartition,
} from "./partitionScope.js";

const buildSqlSecurityContext = (sqlCredentials) => {
  if (!sqlCredentials) {
    throw new Error("Incorrect user name or password");
  }

  const dataSourceId = sqlCredentials?.datasource?.id;
  const teamId = sqlCredentials?.datasource?.team_id;
  const allMembers = sqlCredentials?.user?.members;

  const dataSourceAccessList = getDataSourceAccessList(
    allMembers,
    dataSourceId,
    teamId,
  );

  // Resolve team settings + per-member properties so queryRewrite rules can
  // evaluate `property_source: team` / `property_source: member` lookups for
  // SQL API logins. Without these, every rule blocks and queries get rewritten
  // to the `__blocked_by_access_control__` sentinel.
  const teamMember = Array.isArray(allMembers)
    ? allMembers.find((m) => m.team_id === teamId)
    : null;
  const teamSettings = teamMember?.team?.settings || {};
  const memberProperties = teamMember?.properties || {};

  const dataSourceContext = buildSecurityContext(
    sqlCredentials?.datasource,
    undefined,
    undefined,
    teamSettings,
  );

  // The login's own policy. One without an entry for this data source, or that
  // could not be read, allows nothing.
  const loginAccessList = sqlCredentials.access_list_id
    ? sqlCredentials.access_list?.config?.datasources?.[dataSourceId]?.cubes || {}
    : null;

  return {
    dataSource: dataSourceContext,
    ...dataSourceAccessList,
    loginAccessList,
    teamProperties: teamSettings,
    memberProperties,
  };
};

/**
 * Check SQL authentication for a user.
 *
 * Cube.js v1.6 invokes this callback as `checkSqlAuth(request, user, password)`
 * (see @cubejs-backend/api-gateway/dist/src/sql-server.js — the callback is
 * wrapped with three positional args). Earlier builds passed a single object
 * `{ username, password }`; the defensive branches below keep backward-
 * compatibility with that older shape.
 *
 * Supports two authentication methods:
 * 1. WorkOS / FraiOS JWT as password: password is a JWT, username is the datasource ID
 * 2. Legacy sql_credentials lookup: username/password from the sql_credentials table
 *
 * @param {Object} request - Cube.js SQL request metadata (protocol, method, apiType)
 * @param {string|Object} userArg - Username string (v1.6+) or legacy { username, password } object
 * @param {string} [passwordArg] - Password string (v1.6+); absent in legacy object-shape calls
 * @returns {Promise<{ password: string, securityContext: Object }>}
 */
const checkSqlAuth = async (request, userArg, passwordArg) => {
  // Resolve the two shapes Cube has used for this callback:
  //   new: (request, username: string, password: string)
  //   legacy: (_req, { username, password })
  const username = typeof userArg === "string" ? userArg : userArg?.username;
  const password =
    passwordArg ??
    (typeof userArg === "string" ? undefined : userArg?.password);

  // Auðvitað / QuickLookup self-service SQL credentials (Fag & Fyrirtæki).
  // Handled fail-closed before JWT or legacy sql_credentials paths so WorkOS
  // API keys and `ql_*` usernames never fall through to Hasura lookups.
  if (isAudvitadSqlLogin(username, password)) {
    const auth = await authenticateAudvitadSql(username, password, {
      protocol: request?.protocol || "postgres",
    });
    emitQueryEvent({
      event: "SQL Session Opened",
      accountId: auth.securityContext.tokenPayload?.accountId ?? null,
      partition: auth.securityContext.tokenPayload?.partition ?? null,
      userId: auth.securityContext.userId,
      status: "ok",
      dimensions: {
        surface: "sql-api",
        credential_source: "audvitad-sql",
        plan_tier: auth.securityContext.audvitadSql.tier,
      },
      properties: {
        organization_id: auth.securityContext.audvitadSql.organizationId,
        key_id: auth.securityContext.audvitadSql.keyId,
      },
    });
    return auth;
  }

  // Detect if password looks like a JWT (WorkOS RS256 / FraiOS HS256)
  if (password && password.includes(".") && password.split(".").length === 3) {
    const tokenType = detectTokenType(password);

    if (tokenType === "workos") {
      // WorkOS JWT path — fail closed on verification failure or missing partition
      const payload = await verifyWorkOSToken(password);
      if (!extractTokenPartition(payload)) {
        const error = new Error("403: Partition claim required");
        error.status = 403;
        throw error;
      }
      const userId = await provisionUserFromWorkOS(payload);

      const userData = await findUser({ userId, includeModelCode: false });

      if (!userData.dataSources?.length || !userData.members?.length) {
        const error = new Error(`404: user "${userId}" not found`);
        error.status = 404;
        throw error;
      }

      const partitionScope = resolveActivePartition({
        members: userData.members,
        tokenType: "workos",
        payload,
      });
      const scoped = filterUserByPartition(userData, partitionScope);

      // Username is the datasource ID
      const datasourceId = username;
      const dataSource = scoped.dataSources.find(
        (ds) => ds.id === datasourceId,
      );

      if (!dataSource) {
        const error = new Error(
          `403: access denied for datasource "${datasourceId}"`,
        );
        error.status = 403;
        throw error;
      }

      const userScope = defineUserScope(
        scoped.dataSources,
        scoped.members,
        datasourceId,
      );

      // 099 T089 (FR-091): a SQL-API session was authenticated. WorkOS tokens
      // carry a partition (tenant) but no accountId. Fire-and-forget; never
      // throws / never blocks the login (FR-007). Skips when no tenant.
      emitQueryEvent({
        event: "SQL Session Opened",
        accountId: null,
        partition: payload?.partition ?? null,
        userId,
        status: "ok",
        dimensions: { surface: "sql-api", credential_source: "workos" },
        properties: { datasource_id: datasourceId },
      });

      return {
        password,
        securityContext: {
          userId,
          userScope,
          allowedTeamIds: [...partitionScope.teamIds],
          tokenPayload: {
            accountId: null,
            partition: payload?.partition ?? null,
            tokenType: "workos",
          },
        },
      };
    } else if (tokenType === "fraios") {
      // fraiOS JWT path — fail closed on verification failure or missing partition
      const payload = await verifyFraiOSToken(password);
      if (!extractTokenPartition(payload)) {
        const error = new Error("403: Partition claim required");
        error.status = 403;
        throw error;
      }
      const userId = await provisionUserFromFraiOS(payload);

      const userData = await findUser({ userId, includeModelCode: false });

      if (!userData.dataSources?.length || !userData.members?.length) {
        const error = new Error(`404: user "${userId}" not found`);
        error.status = 404;
        throw error;
      }

      const partitionScope = resolveActivePartition({
        members: userData.members,
        tokenType: "fraios",
        payload,
      });
      const scoped = filterUserByPartition(userData, partitionScope);

      const datasourceId = username;
      const dataSource = scoped.dataSources.find(
        (ds) => ds.id === datasourceId,
      );

      if (!dataSource) {
        const error = new Error(
          `403: access denied for datasource "${datasourceId}"`,
        );
        error.status = 403;
        throw error;
      }

      const userScope = defineUserScope(
        scoped.dataSources,
        scoped.members,
        datasourceId,
      );

      // 099 T089 (FR-091): a SQL-API session was authenticated. fraiOS tokens
      // carry both accountId and partition. Fire-and-forget; never throws /
      // never blocks the login (FR-007). Skips when no tenant.
      emitQueryEvent({
        event: "SQL Session Opened",
        accountId: payload?.accountId ?? null,
        partition: payload?.partition ?? null,
        userId,
        status: "ok",
        dimensions: { surface: "sql-api", credential_source: "fraios" },
        properties: { datasource_id: datasourceId },
      });

      return {
        password,
        securityContext: {
          userId,
          userScope,
          allowedTeamIds: [...partitionScope.teamIds],
          tokenPayload: {
            accountId: payload?.accountId ?? null,
            partition: payload?.partition ?? null,
            tokenType: "fraios",
          },
        },
      };
    }
  }

  // Legacy sql_credentials path — lookup by the plaintext username.
  // Cube.js compares the supplied password against `password` in the return value.
  if (!username || typeof username !== "string") {
    throw new Error("Incorrect user name or password");
  }
  const sqlCredentials = await findSqlCredentials(username);
  const userScope = buildSqlSecurityContext(sqlCredentials);

  return {
    password: sqlCredentials?.password,
    securityContext: {
      userId: sqlCredentials?.user_id,
      userScope,
      tokenPayload: {
        accountId: null,
        partition: userScope?.teamProperties?.partition ?? null,
        tokenType: "legacy-sql-credentials",
      },
    },
  };
};

export default checkSqlAuth;
