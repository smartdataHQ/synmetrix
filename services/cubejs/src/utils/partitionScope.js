/**
 * Active-account partition isolation helpers shared across all CubeJS / Hasura
 * proxy / Model-Management / SQL-API authorization paths.
 *
 * Security invariant:
 * - Any fraiOS acting JWT (ES256 or HS256), any WorkOS RS256 token, or any
 *   token carrying `partition` / `accountId` / `x-hasura-partition` MUST be
 *   strictly scoped to the team(s) matching its active partition.
 * - If a partition-isolated token is missing a `partition` claim, or if its
 *   `partition` matches zero teams for the authenticated user, authorization
 *   MUST fail closed (empty allowed team set / HTTP 403) — NEVER falling back
 *   to all `user.dataSources` or `user.members`.
 * - Legacy native Hasura HS256 UI tokens carrying neither `partition` nor
 *   `accountId` remain unscoped (`enforced: false`) for backward compatibility.
 */

/**
 * Normalize a partition identifier (trimmed, lowercased), or return null if
 * absent/blank/non-string.
 *
 * @param {unknown} partition
 * @returns {string | null}
 */
export function normalizePartition(partition) {
  if (typeof partition !== "string") return null;
  const trimmed = partition.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extract the partition claim from a decoded JWT payload across all supported
 * token formats (fraiOS, WorkOS, and minted Hasura JWTs carrying
 * `x-hasura-partition`).
 *
 * @param {object | null | undefined} payload
 * @param {string} [claimsNamespace]
 * @returns {string | null}
 */
export function extractTokenPartition(
  payload,
  claimsNamespace = process.env.JWT_CLAIMS_NAMESPACE || "hasura",
) {
  if (!payload || typeof payload !== "object") return null;
  const direct = normalizePartition(payload.partition);
  if (direct) return direct;
  const nsClaims = payload[claimsNamespace] || payload.hasura;
  if (nsClaims && typeof nsClaims === "object") {
    const hasuraPartition = normalizePartition(nsClaims["x-hasura-partition"]);
    if (hasuraPartition) return hasuraPartition;
  }
  return null;
}

/**
 * Check whether a team belongs to the active partition.
 *
 * When `team.settings.partition` is a non-empty string, it is authoritative and
 * matches ONLY against `normalizePartition(team.settings.partition)` — a
 * renamed `team.name` can never match a different partition. Only falls back to
 * `normalizePartition(team.name)` when `team.settings.partition` is absent or
 * empty (legacy teams provisioned before `settings.partition`).
 *
 * @param {{ name?: string, settings?: { partition?: string } | null } | null | undefined} team
 * @param {string | null | undefined} partition
 * @returns {boolean}
 */
export function teamMatchesPartition(team, partition) {
  const target = normalizePartition(partition);
  if (!target || !team || typeof team !== "object") return false;
  const settingsPartition = normalizePartition(team.settings?.partition);
  if (settingsPartition !== null) {
    return settingsPartition === target;
  }
  const teamName = normalizePartition(team.name);
  return teamName === target;
}

/**
 * Determine whether a token requires strict fail-closed partition isolation.
 *
 * @param {{ tokenType?: string | null, payload?: object | null }} args
 * @returns {boolean}
 */
export function requiresPartitionIsolation({ tokenType, payload } = {}) {
  if (tokenType === "fraios" || tokenType === "workos") return true;
  if (payload && typeof payload === "object") {
    if (payload.accountId != null && String(payload.accountId).trim() !== "") {
      return true;
    }
    if (extractTokenPartition(payload) !== null) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve the active partition team IDs for a caller.
 *
 * @param {{
 *   members?: Array<{ team_id?: string, team?: object }>,
 *   tokenType?: string | null,
 *   payload?: object | null,
 * }} args
 * @returns {{
 *   enforced: boolean,
 *   partition: string | null,
 *   teamIds: Set<string> | null,
 *   missingPartition: boolean,
 * }}
 */
export function resolveActivePartition({
  members = [],
  tokenType = null,
  payload = null,
} = {}) {
  const partition = extractTokenPartition(payload);
  const enforced = requiresPartitionIsolation({ tokenType, payload });

  if (!enforced) {
    return {
      enforced: false,
      partition: null,
      teamIds: null,
      missingPartition: false,
    };
  }

  if (!partition) {
    return {
      enforced: true,
      partition: null,
      teamIds: new Set(),
      missingPartition: true,
    };
  }

  const teamIds = new Set();
  for (const member of members || []) {
    if (member?.team_id && teamMatchesPartition(member.team, partition)) {
      teamIds.add(member.team_id);
    }
  }

  return {
    enforced: true,
    partition,
    teamIds,
    missingPartition: false,
  };
}

/**
 * Filter a `findUser()` result (`{ dataSources, members }`) strictly to the
 * active partition scope. When `scope.enforced` is true, returns ONLY members
 * and datasources whose `team_id` is in `scope.teamIds` (never falls back).
 *
 * @param {{ dataSources?: Array<object>, members?: Array<object> } | null | undefined} user
 * @param {{ enforced?: boolean, teamIds?: Set<string> | null } | null | undefined} scope
 * @returns {{ dataSources: Array<object>, members: Array<object> }}
 */
export function filterUserByPartition(user, scope) {
  const allDataSources = Array.isArray(user?.dataSources)
    ? user.dataSources
    : [];
  const allMembers = Array.isArray(user?.members) ? user.members : [];

  if (!scope?.enforced) {
    return {
      dataSources: allDataSources,
      members: allMembers,
    };
  }

  const teamIds = scope.teamIds instanceof Set ? scope.teamIds : new Set();
  return {
    members: allMembers.filter((m) => m?.team_id && teamIds.has(m.team_id)),
    dataSources: allDataSources.filter(
      (ds) => ds?.team_id && teamIds.has(ds.team_id),
    ),
  };
}

/**
 * Return true when a verified JWT payload is a read-only Management MCP OAuth
 * token (`provider === "mcp-oauth"` carrying `mcp:manage:read`, or lacking
 * both `mcp:manage` and `mcp:manage:dashboards`).
 *
 * Normal interactive/chat/pipeline/WorkOS/Hasura tokens always return false.
 *
 * @param {object | null | undefined} payload
 * @returns {boolean}
 */
export function isReadOnlyMcpToken(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.provider !== "mcp-oauth") return false;
  const rawScope =
    typeof payload.scope === "string"
      ? payload.scope
      : Array.isArray(payload.scp)
        ? payload.scp.join(" ")
        : typeof payload.scp === "string"
          ? payload.scp
          : "";
  const scopes = new Set(rawScope.split(/\s+/).filter(Boolean));
  const hasRead = scopes.has("mcp:manage:read");
  const hasFull = scopes.has("mcp:manage");
  const hasDashboards = scopes.has("mcp:manage:dashboards");
  return hasRead || (!hasFull && !hasDashboards);
}
