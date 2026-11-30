import { Kind, parse, print } from "graphql";

import { fetchGraphQL } from "./graphql.js";

/**
 * GraphQL active-partition enforcement guard for the Hasura auth proxy
 * (`/v1/graphql`).
 *
 * Enforces strict tenant/active-account isolation for fraiOS, WorkOS, and
 * partition-pinned tokens without requiring Hasura metadata migrations or
 * breaking native legacy Hasura UI tokens:
 *
 * 1. Parses the GraphQL document into an AST (handling named/anonymous
 *    operations, aliases, inline & named fragments with cycle protection,
 *    inline literals, variables, and variable default values).
 * 2. Fails closed on unknown root fields, subscriptions, invalid payloads,
 *    or cross-partition targets.
 * 3. Conjoins (`_and`) a mandatory partition `where` predicate onto EVERY
 *    tenant-scoped table query, aggregate, bulk update/delete, `on_conflict`,
 *    and nested array relationship traversal (including `users { datasources }`,
 *    `teams { members { user { teams } } }`, etc.).
 * 4. Verifies server-side ownership for EVERY `*_by_pk` query/mutation,
 *    every `insert_*` (including nested inserts and upsert-by-ID checks),
 *    every `_set`/`_append` foreign-key mutation, and every Hasura Action.
 */

export class GraphQLPartitionError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "GraphQLPartitionError";
    this.status = status;
  }
}

const TENANT_SCOPED_TABLES = new Set([
  "teams",
  "datasources",
  "branches",
  "versions",
  "dataschemas",
  "request_logs",
  "request_event_logs",
  "sql_credentials",
  "access_lists",
  "members",
  "member_roles",
  "explorations",
  "dashboards",
  "pinned_items",
  "alerts",
  "reports",
  "users",
  "auth_accounts",
]);

const GLOBAL_READONLY_TABLES = new Set(["query_rewrite_rules"]);

const ALL_KNOWN_TABLES = new Set([
  ...TENANT_SCOPED_TABLES,
  ...GLOBAL_READONLY_TABLES,
]);

const INSERTABLE_TABLES = new Set([
  "datasources",
  "branches",
  "versions",
  "dataschemas",
  "access_lists",
  "member_roles",
  "sql_credentials",
  "explorations",
  "dashboards",
  "pinned_items",
  "alerts",
  "reports",
]);

const UPDATABLE_TABLES = new Set([
  "teams",
  "datasources",
  "branches",
  "dataschemas",
  "access_lists",
  "member_roles",
  "dashboards",
  "pinned_items",
  "alerts",
  "reports",
  "users",
]);

const DELETABLE_TABLES = new Set([
  "teams",
  "datasources",
  "branches",
  "dataschemas",
  "access_lists",
  "members",
  "member_roles",
  "sql_credentials",
  "dashboards",
  "pinned_items",
  "alerts",
  "reports",
]);

const NESTED_ARRAY_RELATION_TABLE = new Map();
for (const tbl of TENANT_SCOPED_TABLES) {
  NESTED_ARRAY_RELATION_TABLE.set(tbl, tbl);
  NESTED_ARRAY_RELATION_TABLE.set(`${tbl}_aggregate`, tbl);
}

const NESTED_INSERT_ARRAY_RELATIONS = new Map([
  ["branches", "branches"],
  ["versions", "versions"],
  ["dataschemas", "dataschemas"],
  ["explorations", "explorations"],
  ["sql_credentials", "sql_credentials"],
  ["pinned_items", "pinned_items"],
  ["member_roles", "member_roles"],
  ["alerts", "alerts"],
  ["reports", "reports"],
  ["access_lists", "access_lists"],
  ["dashboards", "dashboards"],
  ["members", "members"],
  ["datasources", "datasources"],
  ["request_logs", "request_logs"],
  ["request_event_logs", "request_event_logs"],
]);

const NESTED_INSERT_OBJECT_RELATIONS = new Map([
  ["datasource", "datasources"],
  ["branch", "branches"],
  ["version", "versions"],
  ["dashboard", "dashboards"],
  ["exploration", "explorations"],
  ["member", "members"],
  ["access_list", "access_lists"],
  ["team", "teams"],
  ["user", "users"],
  ["request_log", "request_logs"],
]);

const TEAM_MUTATION_OPERATORS = [
  "_set",
  "_append",
  "_prepend",
  "_delete_key",
  "_delete_elem",
  "_delete_at_path",
];

const IMMUTABLE_TEAM_COLUMNS = new Set(["name", "settings"]);

function containsKeyCaseInsensitive(value, targetLower, seen = new WeakSet()) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return containsKeyCaseInsensitive(JSON.parse(trimmed), targetLower, seen);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) =>
      containsKeyCaseInsensitive(item, targetLower, seen),
    );
  }
  for (const [k, v] of Object.entries(value)) {
    if (k.trim().toLowerCase() === targetLower) return true;
    if (containsKeyCaseInsensitive(v, targetLower, seen)) return true;
  }
  return false;
}

function rejectPartitionKeyInTeamAction(args, actionName) {
  if (containsKeyCaseInsensitive(args, "partition")) {
    throw new GraphQLPartitionError(
      403,
      `Action "${actionName}" cannot modify the immutable "partition" key`,
    );
  }
}

function rejectImmutableTeamMutation(tableName, opContainer, astNodes = null) {
  if (tableName !== "teams") return;
  if (opContainer && typeof opContainer === "object" && !Array.isArray(opContainer)) {
    for (const op of TEAM_MUTATION_OPERATORS) {
      const payload = opContainer[op];
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        continue;
      }
      for (const col of Object.keys(payload)) {
        if (IMMUTABLE_TEAM_COLUMNS.has(col.toLowerCase())) {
          throw new GraphQLPartitionError(
            403,
            `Modifying team "${col}" via "${op}" is not permitted under a partition-scoped token`,
          );
        }
      }
    }
  }
  if (Array.isArray(astNodes)) {
    for (const node of astNodes) {
      const opName = node?.name?.value;
      if (!TEAM_MUTATION_OPERATORS.includes(opName)) continue;
      if (node.value?.kind === Kind.OBJECT) {
        for (const field of node.value.fields || []) {
          const col = field?.name?.value || "";
          if (IMMUTABLE_TEAM_COLUMNS.has(col.toLowerCase())) {
            throw new GraphQLPartitionError(
              403,
              `Modifying team "${col}" via "${opName}" is not permitted under a partition-scoped token`,
            );
          }
        }
      }
    }
  }
}

// Hasura Actions exposed to `role: user` in services/hasura/metadata/actions.yaml
const ACTION_VALIDATORS = {
  check_connection: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
  },
  fetch_meta: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
    if (args.branch_id != null) requireAllowedBranch(args.branch_id, ctx);
  },
  fetch_tables: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
  },
  gen_dataschemas: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
    requireAllowedBranch(args.branch_id, ctx);
  },
  run_query: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
    if (args.branch_id != null) requireAllowedBranch(args.branch_id, ctx);
  },
  profile_table: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
    requireAllowedBranch(args.branch_id, ctx);
  },
  smart_gen_dataschemas: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
    requireAllowedBranch(args.branch_id, ctx);
  },
  pre_aggregations: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
  },
  pre_aggregation_preview: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
  },
  export_data_models: async (args, ctx) => {
    requireAllowedBranch(args.branch_id, ctx);
  },
  fetch_dataset: async (args, ctx) => {
    await requireOwnedRecord("explorations", args.exploration_id, ctx);
  },
  gen_sql: async (args, ctx) => {
    await requireOwnedRecord("explorations", args.exploration_id, ctx);
  },
  send_test_alert: async (args, ctx) => {
    if (args.explorationId != null) {
      await requireOwnedRecord("explorations", args.explorationId, ctx);
    }
  },
  invite_team_member: async (args, ctx) => {
    requireAllowedTeam(args.teamId, ctx);
  },
  update_team_settings: async (args, ctx) => {
    requireAllowedTeam(args.team_id, ctx);
    rejectPartitionKeyInTeamAction(args, "update_team_settings");
  },
  update_team_properties: async (args, ctx) => {
    requireAllowedTeam(args.team_id, ctx);
    rejectPartitionKeyInTeamAction(args, "update_team_properties");
  },
  update_member_properties: async (args, ctx) => {
    await requireOwnedRecord("members", args.member_id, ctx);
  },
  copy_datasource: async (args, ctx) => {
    requireAllowedDatasource(args.datasource_id, ctx);
    requireAllowedTeam(args.target_team_id, ctx);
  },
  // Cross-tenant/platform actions explicitly forbidden under partition-scoped tokens
  manage_query_rewrite_rule: async () => {
    throw new GraphQLPartitionError(
      403,
      "Action manage_query_rewrite_rule is not permitted under a partition-scoped token",
    );
  },
  list_all_teams: async () => {
    throw new GraphQLPartitionError(
      403,
      "Action list_all_teams is not permitted under a partition-scoped token",
    );
  },
  create_team: async () => {
    throw new GraphQLPartitionError(
      403,
      "Action create_team is not permitted under a partition-scoped token",
    );
  },
};

/**
 * Build the Hasura bool_exp predicate restricting `tableName` strictly to
 * `allowedTeamIds` (and for `users`/`auth_accounts`, the caller's own `userId`).
 */
export function buildPartitionPredicate(tableName, { allowedTeamIds, userId }) {
  const teamIds = [...allowedTeamIds];
  const teamIn = { _in: teamIds };

  switch (tableName) {
    case "teams":
      return { id: teamIn };
    case "datasources":
    case "access_lists":
    case "members":
    case "dashboards":
    case "alerts":
    case "reports":
      return { team_id: teamIn };
    case "branches":
    case "dataschemas":
    case "request_logs":
    case "sql_credentials":
    case "explorations":
      return { datasource: { team_id: teamIn } };
    case "versions":
      return { branch: { datasource: { team_id: teamIn } } };
    case "request_event_logs":
      return { request_log: { datasource: { team_id: teamIn } } };
    case "member_roles":
      return { member: { team_id: teamIn } };
    case "pinned_items":
      return { dashboard: { team_id: teamIn } };
    case "users":
      return {
        _or: [
          { id: { _eq: userId } },
          { members: { team_id: teamIn } },
        ],
      };
    case "auth_accounts":
      return {
        _or: [
          { user_id: { _eq: userId } },
          { user: { members: { team_id: teamIn } } },
        ],
      };
    case "query_rewrite_rules":
      return null;
    default:
      return undefined;
  }
}

export const OWNERSHIP_QUERIES = {
  versions: {
    query: `query ResolveVersionOwner($id: uuid!) { versions_by_pk(id: $id) { id branch { datasource { team_id } } } }`,
    extract: (data) => {
      const row = data?.versions_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      const tid = row.branch?.datasource?.team_id;
      return { exists: true, teamIds: tid ? [tid] : [] };
    },
  },
  dataschemas: {
    query: `query ResolveDataschemaOwner($id: uuid!) { dataschemas_by_pk(id: $id) { id datasource { team_id } } }`,
    extract: (data) => {
      const row = data?.dataschemas_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      const tid = row.datasource?.team_id;
      return { exists: true, teamIds: tid ? [tid] : [] };
    },
  },
  request_logs: {
    query: `query ResolveRequestLogOwner($id: uuid!) { request_logs_by_pk(id: $id) { id datasource { team_id } } }`,
    extract: (data) => {
      const row = data?.request_logs_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      const tid = row.datasource?.team_id;
      return { exists: true, teamIds: tid ? [tid] : [] };
    },
  },
  request_event_logs: {
    query: `query ResolveRequestEventLogOwner($id: uuid!) { request_event_logs_by_pk(id: $id) { id request_log { datasource { team_id } } } }`,
    extract: (data) => {
      const row = data?.request_event_logs_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      const tid = row.request_log?.datasource?.team_id;
      return { exists: true, teamIds: tid ? [tid] : [] };
    },
  },
  sql_credentials: {
    query: `query ResolveSqlCredentialOwner($id: uuid!) { sql_credentials_by_pk(id: $id) { id datasource { team_id } } }`,
    extract: (data) => {
      const row = data?.sql_credentials_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      const tid = row.datasource?.team_id;
      return { exists: true, teamIds: tid ? [tid] : [] };
    },
  },
  access_lists: {
    query: `query ResolveAccessListOwner($id: uuid!) { access_lists_by_pk(id: $id) { id team_id } }`,
    extract: (data) => {
      const row = data?.access_lists_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      return { exists: true, teamIds: row.team_id ? [row.team_id] : [] };
    },
  },
  members: {
    query: `query ResolveMemberOwner($id: uuid!) { members_by_pk(id: $id) { id team_id } }`,
    extract: (data) => {
      const row = data?.members_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      return { exists: true, teamIds: row.team_id ? [row.team_id] : [] };
    },
  },
  member_roles: {
    query: `query ResolveMemberRoleOwner($id: uuid!) { member_roles_by_pk(id: $id) { id member { team_id } } }`,
    extract: (data) => {
      const row = data?.member_roles_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      const tid = row.member?.team_id;
      return { exists: true, teamIds: tid ? [tid] : [] };
    },
  },
  explorations: {
    query: `query ResolveExplorationOwner($id: uuid!) { explorations_by_pk(id: $id) { id datasource { team_id } } }`,
    extract: (data) => {
      const row = data?.explorations_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      const tid = row.datasource?.team_id;
      return { exists: true, teamIds: tid ? [tid] : [] };
    },
  },
  dashboards: {
    query: `query ResolveDashboardOwner($id: uuid!) { dashboards_by_pk(id: $id) { id team_id } }`,
    extract: (data) => {
      const row = data?.dashboards_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      return { exists: true, teamIds: row.team_id ? [row.team_id] : [] };
    },
  },
  pinned_items: {
    query: `query ResolvePinnedItemOwner($id: uuid!) { pinned_items_by_pk(id: $id) { id dashboard { team_id } } }`,
    extract: (data) => {
      const row = data?.pinned_items_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      const tid = row.dashboard?.team_id;
      return { exists: true, teamIds: tid ? [tid] : [] };
    },
  },
  alerts: {
    query: `query ResolveAlertOwner($id: uuid!) { alerts_by_pk(id: $id) { id team_id } }`,
    extract: (data) => {
      const row = data?.alerts_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      return { exists: true, teamIds: row.team_id ? [row.team_id] : [] };
    },
  },
  reports: {
    query: `query ResolveReportOwner($id: uuid!) { reports_by_pk(id: $id) { id team_id } }`,
    extract: (data) => {
      const row = data?.reports_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      return { exists: true, teamIds: row.team_id ? [row.team_id] : [] };
    },
  },
  users: {
    query: `query ResolveUserOwner($id: uuid!) { users_by_pk(id: $id) { id members { team_id } } }`,
    extract: (data) => {
      const row = data?.users_by_pk;
      if (!row) return { exists: false, teamIds: [], userId: null };
      return {
        exists: true,
        userId: row.id,
        teamIds: (row.members || []).map((m) => m.team_id).filter(Boolean),
      };
    },
  },
  auth_accounts: {
    query: `query ResolveAuthAccountOwner($id: uuid!) { auth_accounts_by_pk(id: $id) { id user_id user { members { team_id } } } }`,
    extract: (data) => {
      const row = data?.auth_accounts_by_pk;
      if (!row) return { exists: false, teamIds: [], userId: null };
      return {
        exists: true,
        userId: row.user_id,
        teamIds: (row.user?.members || []).map((m) => m.team_id).filter(Boolean),
      };
    },
  },
  datasources: {
    query: `query ResolveDatasourceOwner($id: uuid!) { datasources_by_pk(id: $id) { id team_id } }`,
    extract: (data) => {
      const row = data?.datasources_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      return { exists: true, teamIds: row.team_id ? [row.team_id] : [] };
    },
  },
  branches: {
    query: `query ResolveBranchOwner($id: uuid!) { branches_by_pk(id: $id) { id datasource { team_id } } }`,
    extract: (data) => {
      const row = data?.branches_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      const tid = row.datasource?.team_id;
      return { exists: true, teamIds: tid ? [tid] : [] };
    },
  },
  teams: {
    query: `query ResolveTeamOwner($id: uuid!) { teams_by_pk(id: $id) { id } }`,
    extract: (data) => {
      const row = data?.teams_by_pk;
      if (!row) return { exists: false, teamIds: [] };
      return { exists: true, teamIds: [row.id] };
    },
  },
};

export async function defaultLookupRecordOwnership(tableName, id) {
  const spec = OWNERSHIP_QUERIES[tableName];
  if (!spec) {
    throw new GraphQLPartitionError(403, `Unsupported table "${tableName}"`);
  }
  const res = await fetchGraphQL(spec.query, { id });
  if (
    (Array.isArray(res?.errors) && res.errors.length > 0) ||
    !res?.data ||
    typeof res.data !== "object"
  ) {
    throw new GraphQLPartitionError(
      503,
      "Unable to verify resource partition ownership",
    );
  }
  return spec.extract(res.data);
}

function isNonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

function requireAllowedTeam(teamId, ctx) {
  if (!isNonEmptyString(teamId) || !ctx.allowedTeamIds.has(teamId)) {
    throw new GraphQLPartitionError(
      403,
      "Access denied: target team is outside the active partition",
    );
  }
}

function requireAllowedDatasource(datasourceId, ctx) {
  if (
    !isNonEmptyString(datasourceId) ||
    !ctx.allowedDatasourceIds.has(datasourceId)
  ) {
    throw new GraphQLPartitionError(
      403,
      "Access denied: target datasource is outside the active partition",
    );
  }
}

function requireAllowedBranch(branchId, ctx) {
  if (!isNonEmptyString(branchId) || !ctx.allowedBranchIds.has(branchId)) {
    throw new GraphQLPartitionError(
      403,
      "Access denied: target branch is outside the active partition",
    );
  }
}

async function lookupOwnershipCached(tableName, id, ctx) {
  const key = `${tableName}:${id}`;
  if (ctx.ownershipCache.has(key)) {
    return ctx.ownershipCache.get(key);
  }
  let info;
  try {
    info = await ctx.lookupOwnership(tableName, id);
  } catch (err) {
    if (err instanceof GraphQLPartitionError) throw err;
    throw new GraphQLPartitionError(
      503,
      "Unable to verify resource partition ownership",
    );
  }
  ctx.ownershipCache.set(key, info);
  return info;
}

function isOwnershipAllowed(tableName, info, ctx) {
  if (!info?.exists) return false;
  if (
    (tableName === "users" || tableName === "auth_accounts") &&
    info.userId &&
    info.userId === ctx.userId
  ) {
    return true;
  }
  return Array.isArray(info.teamIds) && info.teamIds.some((t) => ctx.allowedTeamIds.has(t));
}

async function requireOwnedRecord(tableName, id, ctx) {
  if (!isNonEmptyString(id)) {
    throw new GraphQLPartitionError(
      403,
      "Access denied: missing or invalid target resource identifier",
    );
  }
  if (tableName === "teams") {
    requireAllowedTeam(id, ctx);
    return;
  }
  if (tableName === "datasources") {
    requireAllowedDatasource(id, ctx);
    return;
  }
  if (tableName === "branches") {
    requireAllowedBranch(id, ctx);
    return;
  }
  if (tableName === "users" && id === ctx.userId) {
    return;
  }
  if (tableName === "query_rewrite_rules") {
    return;
  }

  const info = await lookupOwnershipCached(tableName, id, ctx);
  if (!isOwnershipAllowed(tableName, info, ctx)) {
    throw new GraphQLPartitionError(
      403,
      "Access denied: target resource is outside the active partition",
    );
  }
}

async function rejectExistingForeignIdOnInsert(tableName, id, ctx) {
  if (!isNonEmptyString(id)) return;
  if (tableName === "datasources" && ctx.allowedDatasourceIds.has(id)) return;
  if (tableName === "branches" && ctx.allowedBranchIds.has(id)) return;
  if (tableName === "teams" && ctx.allowedTeamIds.has(id)) return;
  const info = await lookupOwnershipCached(tableName, id, ctx);
  if (info?.exists && !isOwnershipAllowed(tableName, info, ctx)) {
    throw new GraphQLPartitionError(
      403,
      "Access denied: target resource ID belongs to another partition",
    );
  }
}

function jsonToAstValue(value) {
  if (value === null || value === undefined) {
    return { kind: Kind.NULL };
  }
  if (typeof value === "string") {
    return { kind: Kind.STRING, value };
  }
  if (typeof value === "boolean") {
    return { kind: Kind.BOOLEAN, value };
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { kind: Kind.INT, value: String(value) }
      : { kind: Kind.FLOAT, value: String(value) };
  }
  if (Array.isArray(value)) {
    return {
      kind: Kind.LIST,
      values: value.map(jsonToAstValue),
    };
  }
  if (typeof value === "object") {
    return {
      kind: Kind.OBJECT,
      fields: Object.entries(value).map(([k, v]) => ({
        kind: Kind.OBJECT_FIELD,
        name: { kind: Kind.NAME, value: k },
        value: jsonToAstValue(v),
      })),
    };
  }
  return { kind: Kind.NULL };
}

const FORBIDDEN_VARIABLE_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function assertSafeVariableName(name) {
  if (typeof name !== "string" || FORBIDDEN_VARIABLE_NAMES.has(name)) {
    throw new GraphQLPartitionError(
      400,
      `Invalid GraphQL variable name "$${String(name)}"`,
    );
  }
}

function setVariable(variables, name, value) {
  assertSafeVariableName(name);
  Object.defineProperty(variables, name, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function setOwnProp(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function cloneVariablesSafe(rawVariables) {
  const out = Object.create(null);
  if (!rawVariables) return out;
  for (const key of Object.keys(rawVariables)) {
    assertSafeVariableName(key);
    setVariable(out, key, structuredClone(rawVariables[key]));
  }
  return out;
}

function finalizeVariablesObject(variables) {
  const out = {};
  for (const key of Object.keys(variables)) {
    assertSafeVariableName(key);
    setOwnProp(out, key, variables[key]);
  }
  return out;
}

function assertNoForbiddenVariablesInAst(node) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) assertNoForbiddenVariablesInAst(item);
    return;
  }
  if (node.kind === Kind.VARIABLE) {
    assertSafeVariableName(node.name?.value);
  } else if (node.kind === Kind.VARIABLE_DEFINITION) {
    assertSafeVariableName(node.variable?.name?.value);
  }
  for (const [key, val] of Object.entries(node)) {
    if (key === "loc") continue;
    if (val && typeof val === "object") {
      assertNoForbiddenVariablesInAst(val);
    }
  }
}

function resolveValueNode(node, variables, varDefaults) {
  if (!node) return undefined;
  switch (node.kind) {
    case Kind.VARIABLE: {
      const name = node.name.value;
      assertSafeVariableName(name);
      if (
        variables &&
        Object.prototype.hasOwnProperty.call(variables, name) &&
        variables[name] !== undefined
      ) {
        return variables[name];
      }
      return varDefaults.has(name) ? varDefaults.get(name) : undefined;
    }
    case Kind.STRING:
    case Kind.ENUM:
      return node.value;
    case Kind.INT:
      return parseInt(node.value, 10);
    case Kind.FLOAT:
      return parseFloat(node.value);
    case Kind.BOOLEAN:
      return node.value;
    case Kind.NULL:
      return null;
    case Kind.LIST:
      return node.values.map((v) =>
        resolveValueNode(v, variables, varDefaults),
      );
    case Kind.OBJECT: {
      const out = {};
      for (const field of node.fields) {
        setOwnProp(
          out,
          field.name.value,
          resolveValueNode(field.value, variables, varDefaults),
        );
      }
      return out;
    }
    default:
      return undefined;
  }
}

function resolveFieldArgs(fieldNode, variables, varDefaults) {
  const args = {};
  for (const arg of fieldNode.arguments || []) {
    setOwnProp(
      args,
      arg.name.value,
      resolveValueNode(arg.value, variables, varDefaults),
    );
  }
  return args;
}

function cloneAst(node) {
  return JSON.parse(JSON.stringify(node));
}

function sanitizeWhereObject(obj, ctx, opts = {}) {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeWhereObject(item, ctx, opts));
  }
  const out = {};
  for (const [key, val] of Object.entries(obj)) {
    if (FORBIDDEN_VARIABLE_NAMES.has(key)) {
      throw new GraphQLPartitionError(
        400,
        `Invalid where predicate key "${key}"`,
      );
    }
    if (key === "_exists") {
      throw new GraphQLPartitionError(
        403,
        "Operator _exists is not permitted under a partition-scoped token",
      );
    }
    if (opts.forbidCreator && key === "creator") {
      throw new GraphQLPartitionError(
        403,
        'Relationship "query_rewrite_rules.creator" is not permitted under a partition-scoped token',
      );
    }
    if (
      key.endsWith("_aggregate") &&
      TENANT_SCOPED_TABLES.has(key.slice(0, -"_aggregate".length))
    ) {
      throw new GraphQLPartitionError(
        403,
        `Aggregate filter "${key}" is not permitted inside where under a partition-scoped token`,
      );
    }
    if (key === "_and" || key === "_or") {
      setOwnProp(
        out,
        key,
        Array.isArray(val)
          ? val.map((item) => sanitizeWhereObject(item, ctx, opts))
          : sanitizeWhereObject(val, ctx, opts),
      );
      continue;
    }
    if (key === "_not") {
      setOwnProp(out, key, sanitizeWhereObject(val, ctx, opts));
      continue;
    }
    if (
      TENANT_SCOPED_TABLES.has(key) &&
      val &&
      typeof val === "object" &&
      !Array.isArray(val)
    ) {
      const sanitizedNested = sanitizeWhereObject(val, ctx);
      const nestedPred = buildPartitionPredicate(key, ctx);
      setOwnProp(
        out,
        key,
        nestedPred ? { _and: [nestedPred, sanitizedNested] } : sanitizedNested,
      );
      continue;
    }
    if (val && typeof val === "object" && !Array.isArray(val)) {
      // Recurse into object relationship filters (e.g. user, account, datasource, branch, etc.)
      setOwnProp(out, key, sanitizeWhereObject(val, ctx));
      continue;
    }
    setOwnProp(out, key, val);
  }
  return out;
}

function sanitizeWhereAstNode(node, ctx, opts = {}) {
  if (!node) return node;
  if (node.kind === Kind.VARIABLE) {
    const varName = node.name.value;
    assertSafeVariableName(varName);
    if (
      Object.prototype.hasOwnProperty.call(ctx.variables, varName) &&
      ctx.variables[varName] !== undefined
    ) {
      setVariable(
        ctx.variables,
        varName,
        sanitizeWhereObject(ctx.variables[varName], ctx, opts),
      );
    } else if (ctx.varDefaults.has(varName)) {
      const sanitizedDefault = sanitizeWhereObject(
        ctx.varDefaults.get(varName),
        ctx,
        opts,
      );
      setVariable(ctx.variables, varName, sanitizedDefault);
    }
    return node;
  }
  if (node.kind === Kind.LIST) {
    node.values = node.values.map((v) => sanitizeWhereAstNode(v, ctx, opts));
    return node;
  }
  if (node.kind === Kind.OBJECT) {
    for (const field of node.fields) {
      const key = field.name.value;
      if (key === "_exists") {
        throw new GraphQLPartitionError(
          403,
          "Operator _exists is not permitted under a partition-scoped token",
        );
      }
      if (opts.forbidCreator && key === "creator") {
        throw new GraphQLPartitionError(
          403,
          'Relationship "query_rewrite_rules.creator" is not permitted under a partition-scoped token',
        );
      }
      if (
        key.endsWith("_aggregate") &&
        TENANT_SCOPED_TABLES.has(key.slice(0, -"_aggregate".length))
      ) {
        throw new GraphQLPartitionError(
          403,
          `Aggregate filter "${key}" is not permitted inside where under a partition-scoped token`,
        );
      }
      if (key === "_and" || key === "_or" || key === "_not") {
        field.value = sanitizeWhereAstNode(field.value, ctx, opts);
        continue;
      }
      if (TENANT_SCOPED_TABLES.has(key)) {
        const nestedPred = buildPartitionPredicate(key, ctx);
        if (field.value.kind === Kind.VARIABLE) {
          wrapWhereVariable(field.value.name.value, key, nestedPred, ctx);
        } else if (field.value.kind === Kind.OBJECT) {
          sanitizeWhereAstNode(field.value, ctx);
          if (nestedPred) {
            field.value = {
              kind: Kind.OBJECT,
              fields: [
                {
                  kind: Kind.OBJECT_FIELD,
                  name: { kind: Kind.NAME, value: "_and" },
                  value: {
                    kind: Kind.LIST,
                    values: [jsonToAstValue(nestedPred), field.value],
                  },
                },
              ],
            };
          }
        } else if (field.value.kind === Kind.NULL) {
          if (nestedPred) field.value = jsonToAstValue(nestedPred);
        } else {
          throw new GraphQLPartitionError(
            400,
            `Invalid nested filter on "${key}"`,
          );
        }
        continue;
      }
      if (
        field.value.kind === Kind.OBJECT ||
        field.value.kind === Kind.LIST ||
        field.value.kind === Kind.VARIABLE
      ) {
        // Recurse into object relationship filters (e.g. user, account, datasource, branch)
        // Skip leaf scalar comparison operators (_eq, _in, _ilike, etc.)
        if (!key.startsWith("_")) {
          field.value = sanitizeWhereAstNode(field.value, ctx);
        }
      }
    }
    return node;
  }
  return node;
}

function validateOrderByValue(val, opts = {}) {
  if (!val || typeof val !== "object") return;
  if (Array.isArray(val)) {
    for (const item of val) validateOrderByValue(item, opts);
    return;
  }
  for (const [key, child] of Object.entries(val)) {
    if (opts.forbidCreator && key === "creator") {
      throw new GraphQLPartitionError(
        403,
        'Relationship "query_rewrite_rules.creator" is not permitted under a partition-scoped token',
      );
    }
    if (
      key.endsWith("_aggregate") &&
      TENANT_SCOPED_TABLES.has(key.slice(0, -"_aggregate".length))
    ) {
      throw new GraphQLPartitionError(
        403,
        `Aggregate ordering "${key}" is not permitted under a partition-scoped token`,
      );
    }
    if (child && typeof child === "object") {
      validateOrderByValue(child);
    }
  }
}

function checkOrderByArgument(fieldNode, ctx, opts = {}) {
  const orderByArg = (fieldNode.arguments || []).find(
    (a) => a.name.value === "order_by",
  );
  if (!orderByArg) return;
  const resolved = resolveValueNode(
    orderByArg.value,
    ctx.variables,
    ctx.varDefaults,
  );
  validateOrderByValue(resolved, opts);
}

function wrapWhereVariable(varName, tableName, predicate, ctx) {
  assertSafeVariableName(varName);
  if (ctx.wrappedBoolExpVars.has(varName)) {
    if (ctx.wrappedBoolExpVars.get(varName) !== tableName) {
      throw new GraphQLPartitionError(
        403,
        `Variable "$${varName}" cannot be shared across different tables`,
      );
    }
    return;
  }
  const hasRuntime =
    Object.prototype.hasOwnProperty.call(ctx.variables, varName) &&
    ctx.variables[varName] !== undefined;
  const existing = hasRuntime
    ? ctx.variables[varName]
    : ctx.varDefaults.has(varName)
      ? ctx.varDefaults.get(varName)
      : null;

  if (
    existing !== null &&
    existing !== undefined &&
    (typeof existing !== "object" || Array.isArray(existing))
  ) {
    throw new GraphQLPartitionError(
      400,
      `Invalid where variable "$${varName}"`,
    );
  }
  const sanitized = existing ? sanitizeWhereObject(existing, ctx) : null;
  setVariable(
    ctx.variables,
    varName,
    sanitized && Object.keys(sanitized).length > 0
      ? { _and: [predicate, sanitized] }
      : predicate,
  );
  ctx.wrappedBoolExpVars.set(varName, tableName);
}

function injectWhereOnField(fieldNode, tableName, ctx) {
  if (ctx.rewrittenFields.has(fieldNode)) return;
  ctx.rewrittenFields.add(fieldNode);

  const whereOpts = { forbidCreator: tableName === "query_rewrite_rules" };
  checkOrderByArgument(fieldNode, ctx, whereOpts);

  const predicate = buildPartitionPredicate(tableName, ctx);
  if (predicate === undefined) {
    throw new GraphQLPartitionError(403, `Unsupported table "${tableName}"`);
  }
  if (predicate === null) {
    // Platform-global read-only table: still sanitize any where clause for _exists / nested filters / creator
    const whereArg = (fieldNode.arguments || []).find(
      (a) => a.name.value === "where",
    );
    if (whereArg && whereArg.value.kind !== Kind.NULL) {
      sanitizeWhereAstNode(whereArg.value, ctx, whereOpts);
    }
    return;
  }

  if (!Array.isArray(fieldNode.arguments)) {
    fieldNode.arguments = [];
  }

  const whereArg = fieldNode.arguments.find(
    (a) => a.name.value === "where",
  );
  if (!whereArg) {
    fieldNode.arguments.push({
      kind: Kind.ARGUMENT,
      name: { kind: Kind.NAME, value: "where" },
      value: jsonToAstValue(predicate),
    });
    return;
  }

  if (whereArg.value.kind === Kind.NULL) {
    whereArg.value = jsonToAstValue(predicate);
    return;
  }

  if (whereArg.value.kind === Kind.VARIABLE) {
    wrapWhereVariable(whereArg.value.name.value, tableName, predicate, ctx);
    return;
  }

  if (whereArg.value.kind === Kind.OBJECT) {
    sanitizeWhereAstNode(whereArg.value, ctx);
    whereArg.value = {
      kind: Kind.OBJECT,
      fields: [
        {
          kind: Kind.OBJECT_FIELD,
          name: { kind: Kind.NAME, value: "_and" },
          value: {
            kind: Kind.LIST,
            values: [jsonToAstValue(predicate), whereArg.value],
          },
        },
      ],
    };
    return;
  }

  throw new GraphQLPartitionError(400, "Invalid where argument expression");
}

function injectOnConflictWhere(fieldNode, tableName, ctx) {
  const predicate = buildPartitionPredicate(tableName, ctx);
  if (!predicate) return;

  const conflictArg = (fieldNode.arguments || []).find(
    (a) => a.name.value === "on_conflict",
  );
  if (!conflictArg || conflictArg.value.kind === Kind.NULL) return;

  if (conflictArg.value.kind === Kind.VARIABLE) {
    const varName = conflictArg.value.name.value;
    assertSafeVariableName(varName);
    const key = `on_conflict:${varName}`;
    if (ctx.wrappedBoolExpVars.has(key)) {
      if (ctx.wrappedBoolExpVars.get(key) !== tableName) {
        throw new GraphQLPartitionError(
          403,
          `Variable "$${varName}" cannot be shared across tables`,
        );
      }
      return;
    }
    const existing = resolveValueNode(
      conflictArg.value,
      ctx.variables,
      ctx.varDefaults,
    );
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      throw new GraphQLPartitionError(400, "Invalid on_conflict argument");
    }
    setVariable(ctx.variables, varName, {
      ...existing,
      where:
        existing.where && typeof existing.where === "object"
          ? { _and: [predicate, sanitizeWhereObject(existing.where, ctx)] }
          : predicate,
    });
    ctx.wrappedBoolExpVars.set(key, tableName);
    return;
  }

  if (conflictArg.value.kind === Kind.OBJECT) {
    const whereField = conflictArg.value.fields.find(
      (f) => f.name.value === "where",
    );
    if (!whereField) {
      conflictArg.value.fields.push({
        kind: Kind.OBJECT_FIELD,
        name: { kind: Kind.NAME, value: "where" },
        value: jsonToAstValue(predicate),
      });
    } else if (whereField.value.kind === Kind.NULL) {
      whereField.value = jsonToAstValue(predicate);
    } else if (whereField.value.kind === Kind.VARIABLE) {
      wrapWhereVariable(whereField.value.name.value, tableName, predicate, ctx);
    } else if (whereField.value.kind === Kind.OBJECT) {
      sanitizeWhereAstNode(whereField.value, ctx);
      whereField.value = {
        kind: Kind.OBJECT,
        fields: [
          {
            kind: Kind.OBJECT_FIELD,
            name: { kind: Kind.NAME, value: "_and" },
            value: {
              kind: Kind.LIST,
              values: [jsonToAstValue(predicate), whereField.value],
            },
          },
        ],
      };
    } else {
      throw new GraphQLPartitionError(400, "Invalid on_conflict.where expression");
    }
    return;
  }

  throw new GraphQLPartitionError(400, "Invalid on_conflict argument");
}

async function validateMutationForeignKeys(tableName, inputObj, ctx) {
  if (!inputObj || typeof inputObj !== "object" || Array.isArray(inputObj)) {
    return;
  }
  const has = (k) => Object.prototype.hasOwnProperty.call(inputObj, k);

  if (has("team_id")) {
    requireAllowedTeam(inputObj.team_id, ctx);
  }
  if (has("datasource_id")) {
    requireAllowedDatasource(inputObj.datasource_id, ctx);
  }
  if (has("branch_id")) {
    if (!(inputObj.branch_id === null && tableName === "explorations")) {
      requireAllowedBranch(inputObj.branch_id, ctx);
    }
  }
  if (has("version_id")) {
    await requireOwnedRecord("versions", inputObj.version_id, ctx);
  }
  if (has("member_id")) {
    await requireOwnedRecord("members", inputObj.member_id, ctx);
  }
  if (has("access_list_id") && inputObj.access_list_id !== null) {
    await requireOwnedRecord("access_lists", inputObj.access_list_id, ctx);
  }
  if (has("dashboard_id")) {
    await requireOwnedRecord("dashboards", inputObj.dashboard_id, ctx);
  }
  if (has("exploration_id")) {
    if (!(inputObj.exploration_id === null && tableName === "pinned_items")) {
      await requireOwnedRecord("explorations", inputObj.exploration_id, ctx);
    }
  }
  if (has("request_id")) {
    await requireOwnedRecord("request_logs", inputObj.request_id, ctx);
  }
}

async function validateInsertObject(
  tableName,
  obj,
  ctx,
  parentTable = null,
) {
  if (!INSERTABLE_TABLES.has(tableName)) {
    throw new GraphQLPartitionError(
      403,
      `Insert into "${tableName}" is not permitted under a partition-scoped token`,
    );
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new GraphQLPartitionError(400, "Invalid insert object");
  }

  // Prevent upsert-by-ID hijacking of an existing foreign-partition record
  if (obj.id !== undefined && obj.id !== null) {
    await rejectExistingForeignIdOnInsert(tableName, obj.id, ctx);
  }

  switch (tableName) {
    case "datasources":
    case "access_lists":
    case "dashboards":
      requireAllowedTeam(obj.team_id, ctx);
      break;
    case "alerts":
    case "reports":
      requireAllowedTeam(obj.team_id, ctx);
      await requireOwnedRecord("explorations", obj.exploration_id, ctx);
      break;
    case "branches":
      if (parentTable !== "datasources" || obj.datasource_id !== undefined) {
        requireAllowedDatasource(obj.datasource_id, ctx);
      }
      break;
    case "versions":
      if (parentTable !== "branches" || obj.branch_id !== undefined) {
        requireAllowedBranch(obj.branch_id, ctx);
      }
      break;
    case "dataschemas":
      if (
        (parentTable !== "datasources" && parentTable !== "versions") ||
        obj.datasource_id !== undefined
      ) {
        requireAllowedDatasource(obj.datasource_id, ctx);
      }
      if (obj.version_id !== undefined && obj.version_id !== null) {
        await requireOwnedRecord("versions", obj.version_id, ctx);
      }
      break;
    case "sql_credentials":
      requireAllowedDatasource(obj.datasource_id, ctx);
      if (obj.team_id !== undefined) {
        requireAllowedTeam(obj.team_id, ctx);
      }
      if (obj.user_id !== undefined && obj.user_id !== ctx.userId) {
        throw new GraphQLPartitionError(
          403,
          "Access denied: sql_credentials user_id must match the authenticated caller",
        );
      }
      break;
    case "explorations":
      if (parentTable !== "datasources" || obj.datasource_id !== undefined) {
        requireAllowedDatasource(obj.datasource_id, ctx);
      }
      if (obj.branch_id !== undefined && obj.branch_id !== null) {
        requireAllowedBranch(obj.branch_id, ctx);
      }
      break;
    case "member_roles":
      await requireOwnedRecord("members", obj.member_id, ctx);
      if (obj.access_list_id !== undefined && obj.access_list_id !== null) {
        await requireOwnedRecord("access_lists", obj.access_list_id, ctx);
      }
      break;
    case "pinned_items":
      if (parentTable !== "dashboards" || obj.dashboard_id !== undefined) {
        await requireOwnedRecord("dashboards", obj.dashboard_id, ctx);
      }
      if (obj.exploration_id !== undefined && obj.exploration_id !== null) {
        await requireOwnedRecord("explorations", obj.exploration_id, ctx);
      }
      break;
    default:
      throw new GraphQLPartitionError(403, `Unsupported insert "${tableName}"`);
  }

  // Recursively validate nested array/object relationship inserts
  for (const [key, value] of Object.entries(obj)) {
    if (!value || typeof value !== "object") continue;
    const isArrayRel = NESTED_INSERT_ARRAY_RELATIONS.has(key);
    const isObjectRel = NESTED_INSERT_OBJECT_RELATIONS.has(key);
    if (isArrayRel || isObjectRel) {
      if (value.on_conflict !== undefined && value.on_conflict !== null) {
        throw new GraphQLPartitionError(
          403,
          `Nested "on_conflict" on "${key}" is not permitted under a partition-scoped token`,
        );
      }
      if (isArrayRel && "data" in value) {
        const childTable = NESTED_INSERT_ARRAY_RELATIONS.get(key);
        const rows = Array.isArray(value.data) ? value.data : [value.data];
        for (const row of rows) {
          await validateInsertObject(childTable, row, ctx, tableName);
        }
      } else if (isObjectRel && "data" in value) {
        const childTable = NESTED_INSERT_OBJECT_RELATIONS.get(key);
        await validateInsertObject(childTable, value.data, ctx, tableName);
      }
    }
  }
}

/**
 * Recursively walk nested selection sets inside Hasura table results and
 * inject partition `where` predicates on every nested array relationship
 * (e.g. `user { datasources { id } }`, `team { members { user { teams { id } } } }`),
 * and reject unscoped `query_rewrite_rules.creator` traversal.
 */
function scopeNestedSelectionSet(
  selectionSet,
  ctx,
  activeFragments,
  currentTable = null,
) {
  if (!selectionSet?.selections) return;
  for (const sel of selectionSet.selections) {
    if (sel.kind === Kind.FIELD) {
      const fieldName = sel.name.value;
      if (fieldName.startsWith("__")) continue;
      if (currentTable === "query_rewrite_rules" && fieldName === "creator") {
        throw new GraphQLPartitionError(
          403,
          'Relationship "query_rewrite_rules.creator" is not permitted under a partition-scoped token',
        );
      }
      if (sel.selectionSet) {
        const nestedTable = NESTED_ARRAY_RELATION_TABLE.get(fieldName);
        if (nestedTable) {
          injectWhereOnField(sel, nestedTable, ctx);
        }
        const nextTable =
          nestedTable ||
          (currentTable === "query_rewrite_rules" && fieldName === "nodes"
            ? "query_rewrite_rules"
            : null);
        scopeNestedSelectionSet(
          sel.selectionSet,
          ctx,
          activeFragments,
          nextTable,
        );
      }
    } else if (sel.kind === Kind.INLINE_FRAGMENT) {
      scopeNestedSelectionSet(
        sel.selectionSet,
        ctx,
        activeFragments,
        currentTable,
      );
    } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
      const fragName = sel.name.value;
      if (activeFragments.has(fragName)) {
        throw new GraphQLPartitionError(
          400,
          `Cyclic fragment spread "${fragName}"`,
        );
      }
      const frag = ctx.fragments.get(fragName);
      if (!frag) {
        throw new GraphQLPartitionError(400, `Unknown fragment "${fragName}"`);
      }
      ctx.usedFragments.add(fragName);
      activeFragments.add(fragName);
      scopeNestedSelectionSet(
        frag.selectionSet,
        ctx,
        activeFragments,
        currentTable,
      );
      activeFragments.delete(fragName);
    }
  }
}

function expandRootSelections(selectionSet, ctx, activeFragments = new Set()) {
  const fields = [];
  for (const sel of selectionSet?.selections || []) {
    if (sel.kind === Kind.FIELD) {
      fields.push(sel);
    } else if (sel.kind === Kind.INLINE_FRAGMENT) {
      fields.push(
        ...expandRootSelections(sel.selectionSet, ctx, activeFragments),
      );
    } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
      const fragName = sel.name.value;
      if (activeFragments.has(fragName)) {
        throw new GraphQLPartitionError(
          400,
          `Cyclic fragment spread "${fragName}"`,
        );
      }
      const frag = ctx.fragments.get(fragName);
      if (!frag) {
        throw new GraphQLPartitionError(400, `Unknown fragment "${fragName}"`);
      }
      ctx.usedFragments.add(fragName);
      activeFragments.add(fragName);
      fields.push(
        ...expandRootSelections(frag.selectionSet, ctx, activeFragments),
      );
      activeFragments.delete(fragName);
    }
  }
  return fields;
}

function collectUsedFragments(selectionSet, ctx, activeFragments = new Set()) {
  if (!selectionSet?.selections) return;
  for (const sel of selectionSet.selections) {
    if (sel.kind === Kind.FIELD && sel.selectionSet) {
      collectUsedFragments(sel.selectionSet, ctx, activeFragments);
    } else if (sel.kind === Kind.INLINE_FRAGMENT) {
      collectUsedFragments(sel.selectionSet, ctx, activeFragments);
    } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
      const fragName = sel.name.value;
      if (activeFragments.has(fragName)) {
        throw new GraphQLPartitionError(
          400,
          `Cyclic fragment spread "${fragName}"`,
        );
      }
      const frag = ctx.fragments.get(fragName);
      if (!frag) {
        throw new GraphQLPartitionError(400, `Unknown fragment "${fragName}"`);
      }
      ctx.usedFragments.add(fragName);
      activeFragments.add(fragName);
      collectUsedFragments(frag.selectionSet, ctx, activeFragments);
      activeFragments.delete(fragName);
    }
  }
}

async function handleQueryRootField(fieldNode, ctx) {
  const name = fieldNode.name.value;
  if (name === "__typename" || name === "__schema" || name === "__type") {
    collectUsedFragments(fieldNode.selectionSet, ctx);
    return;
  }

  // Hasura Actions exposed as Query fields
  if (Object.prototype.hasOwnProperty.call(ACTION_VALIDATORS, name)) {
    const args = resolveFieldArgs(fieldNode, ctx.variables, ctx.varDefaults);
    await ACTION_VALIDATORS[name](args, ctx);
    collectUsedFragments(fieldNode.selectionSet, ctx);
    return;
  }

  // <table>_by_pk
  if (name.endsWith("_by_pk")) {
    const tableName = name.slice(0, -"_by_pk".length);
    if (!ALL_KNOWN_TABLES.has(tableName)) {
      throw new GraphQLPartitionError(
        403,
        `Operation "${name}" is not permitted`,
      );
    }
    const args = resolveFieldArgs(fieldNode, ctx.variables, ctx.varDefaults);
    await requireOwnedRecord(tableName, args.id, ctx);
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set(), tableName);
    return;
  }

  // <table>_aggregate
  if (name.endsWith("_aggregate")) {
    const tableName = name.slice(0, -"_aggregate".length);
    if (!ALL_KNOWN_TABLES.has(tableName)) {
      throw new GraphQLPartitionError(
        403,
        `Operation "${name}" is not permitted`,
      );
    }
    injectWhereOnField(fieldNode, tableName, ctx);
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set(), tableName);
    return;
  }

  // <table> list query
  if (ALL_KNOWN_TABLES.has(name)) {
    injectWhereOnField(fieldNode, name, ctx);
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set(), name);
    return;
  }

  // Fail closed on any unrecognized root query field
  throw new GraphQLPartitionError(403, `Operation "${name}" is not permitted`);
}

async function handleMutationRootField(fieldNode, ctx) {
  const name = fieldNode.name.value;
  if (name === "__typename") return;

  // Hasura Actions exposed as Mutation fields
  if (Object.prototype.hasOwnProperty.call(ACTION_VALIDATORS, name)) {
    const args = resolveFieldArgs(fieldNode, ctx.variables, ctx.varDefaults);
    await ACTION_VALIDATORS[name](args, ctx);
    collectUsedFragments(fieldNode.selectionSet, ctx);
    return;
  }

  // insert_<table>_one
  if (name.startsWith("insert_") && name.endsWith("_one")) {
    const tableName = name.slice("insert_".length, -"_one".length);
    const args = resolveFieldArgs(fieldNode, ctx.variables, ctx.varDefaults);
    await validateInsertObject(tableName, args.object, ctx);
    injectOnConflictWhere(fieldNode, tableName, ctx);
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set());
    return;
  }

  // insert_<table>
  if (name.startsWith("insert_")) {
    const tableName = name.slice("insert_".length);
    const args = resolveFieldArgs(fieldNode, ctx.variables, ctx.varDefaults);
    if (!Array.isArray(args.objects)) {
      throw new GraphQLPartitionError(400, "objects array is required");
    }
    for (const obj of args.objects) {
      await validateInsertObject(tableName, obj, ctx);
    }
    injectOnConflictWhere(fieldNode, tableName, ctx);
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set());
    return;
  }

  // update_<table>_by_pk
  if (name.startsWith("update_") && name.endsWith("_by_pk")) {
    const tableName = name.slice("update_".length, -"_by_pk".length);
    if (!UPDATABLE_TABLES.has(tableName)) {
      throw new GraphQLPartitionError(
        403,
        `Mutation "${name}" is not permitted`,
      );
    }
    const args = resolveFieldArgs(fieldNode, ctx.variables, ctx.varDefaults);
    const pkId = args.pk_columns?.id;
    if (tableName === "users" && pkId !== ctx.userId) {
      throw new GraphQLPartitionError(
        403,
        "Access denied: cannot modify another user",
      );
    }
    await requireOwnedRecord(tableName, pkId, ctx);
    rejectImmutableTeamMutation(tableName, args, fieldNode.arguments);
    await validateMutationForeignKeys(tableName, args._set, ctx);
    await validateMutationForeignKeys(tableName, args._append, ctx);
    await validateMutationForeignKeys(tableName, args._prepend, ctx);
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set());
    return;
  }

  // update_<table>_many
  if (name.startsWith("update_") && name.endsWith("_many")) {
    const tableName = name.slice("update_".length, -"_many".length);
    if (!UPDATABLE_TABLES.has(tableName)) {
      throw new GraphQLPartitionError(
        403,
        `Mutation "${name}" is not permitted`,
      );
    }
    const predicate =
      tableName === "users"
        ? { id: { _eq: ctx.userId } }
        : buildPartitionPredicate(tableName, ctx);
    const updatesArg = (fieldNode.arguments || []).find(
      (a) => a.name.value === "updates",
    );
    if (!updatesArg) {
      throw new GraphQLPartitionError(400, "updates argument is required");
    }
    if (updatesArg.value.kind === Kind.VARIABLE) {
      const varName = updatesArg.value.name.value;
      assertSafeVariableName(varName);
      const items = resolveValueNode(
        updatesArg.value,
        ctx.variables,
        ctx.varDefaults,
      );
      if (!Array.isArray(items)) {
        throw new GraphQLPartitionError(400, "updates must be an array");
      }
      const rewrittenItems = [];
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new GraphQLPartitionError(400, "Invalid update entry");
        }
        rejectImmutableTeamMutation(tableName, item);
        await validateMutationForeignKeys(tableName, item._set, ctx);
        await validateMutationForeignKeys(tableName, item._append, ctx);
        await validateMutationForeignKeys(tableName, item._prepend, ctx);
        rewrittenItems.push({
          ...item,
          where:
            item.where && typeof item.where === "object"
              ? { _and: [predicate, sanitizeWhereObject(item.where, ctx)] }
              : predicate,
        });
      }
      setVariable(ctx.variables, varName, rewrittenItems);
    } else if (updatesArg.value.kind === Kind.LIST) {
      for (const elem of updatesArg.value.values) {
        const resolved = resolveValueNode(elem, ctx.variables, ctx.varDefaults);
        if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) {
          throw new GraphQLPartitionError(400, "Invalid update entry");
        }
        rejectImmutableTeamMutation(
          tableName,
          resolved,
          elem.kind === Kind.OBJECT ? elem.fields : null,
        );
        await validateMutationForeignKeys(tableName, resolved._set, ctx);
        await validateMutationForeignKeys(tableName, resolved._append, ctx);
        await validateMutationForeignKeys(tableName, resolved._prepend, ctx);
        if (elem.kind === Kind.VARIABLE) {
          const vName = elem.name.value;
          setVariable(ctx.variables, vName, {
            ...resolved,
            where:
              resolved.where && typeof resolved.where === "object"
                ? { _and: [predicate, sanitizeWhereObject(resolved.where, ctx)] }
                : predicate,
          });
        } else if (elem.kind === Kind.OBJECT) {
          const whereField = elem.fields.find((f) => f.name.value === "where");
          if (!whereField) {
            elem.fields.push({
              kind: Kind.OBJECT_FIELD,
              name: { kind: Kind.NAME, value: "where" },
              value: jsonToAstValue(predicate),
            });
          } else if (whereField.value.kind === Kind.VARIABLE) {
            wrapWhereVariable(
              whereField.value.name.value,
              tableName === "users" ? "users:self" : tableName,
              predicate,
              ctx,
            );
          } else if (whereField.value.kind === Kind.OBJECT) {
            sanitizeWhereAstNode(whereField.value, ctx);
            whereField.value = {
              kind: Kind.OBJECT,
              fields: [
                {
                  kind: Kind.OBJECT_FIELD,
                  name: { kind: Kind.NAME, value: "_and" },
                  value: {
                    kind: Kind.LIST,
                    values: [jsonToAstValue(predicate), whereField.value],
                  },
                },
              ],
            };
          } else {
            whereField.value = jsonToAstValue(predicate);
          }
        } else {
          throw new GraphQLPartitionError(400, "Invalid update entry");
        }
      }
    } else {
      throw new GraphQLPartitionError(400, "Invalid updates argument");
    }
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set());
    return;
  }

  // update_<table>
  if (name.startsWith("update_")) {
    const tableName = name.slice("update_".length);
    if (!UPDATABLE_TABLES.has(tableName)) {
      throw new GraphQLPartitionError(
        403,
        `Mutation "${name}" is not permitted`,
      );
    }
    const args = resolveFieldArgs(fieldNode, ctx.variables, ctx.varDefaults);
    rejectImmutableTeamMutation(tableName, args, fieldNode.arguments);
    await validateMutationForeignKeys(tableName, args._set, ctx);
    await validateMutationForeignKeys(tableName, args._append, ctx);
    await validateMutationForeignKeys(tableName, args._prepend, ctx);
    if (tableName === "users") {
      // Users may only update themselves
      const selfPredicate = { id: { _eq: ctx.userId } };
      const whereArg = (fieldNode.arguments || []).find(
        (a) => a.name.value === "where",
      );
      if (!whereArg) {
        fieldNode.arguments = fieldNode.arguments || [];
        fieldNode.arguments.push({
          kind: Kind.ARGUMENT,
          name: { kind: Kind.NAME, value: "where" },
          value: jsonToAstValue(selfPredicate),
        });
      } else if (whereArg.value.kind === Kind.VARIABLE) {
        wrapWhereVariable(
          whereArg.value.name.value,
          "users:self",
          selfPredicate,
          ctx,
        );
      } else if (whereArg.value.kind === Kind.OBJECT) {
        sanitizeWhereAstNode(whereArg.value, ctx);
        whereArg.value = {
          kind: Kind.OBJECT,
          fields: [
            {
              kind: Kind.OBJECT_FIELD,
              name: { kind: Kind.NAME, value: "_and" },
              value: {
                kind: Kind.LIST,
                values: [jsonToAstValue(selfPredicate), whereArg.value],
              },
            },
          ],
        };
      } else {
        whereArg.value = jsonToAstValue(selfPredicate);
      }
    } else {
      injectWhereOnField(fieldNode, tableName, ctx);
    }
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set());
    return;
  }

  // delete_<table>_by_pk
  if (name.startsWith("delete_") && name.endsWith("_by_pk")) {
    const tableName = name.slice("delete_".length, -"_by_pk".length);
    if (!DELETABLE_TABLES.has(tableName)) {
      throw new GraphQLPartitionError(
        403,
        `Mutation "${name}" is not permitted`,
      );
    }
    const args = resolveFieldArgs(fieldNode, ctx.variables, ctx.varDefaults);
    await requireOwnedRecord(tableName, args.id, ctx);
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set());
    return;
  }

  // delete_<table>
  if (name.startsWith("delete_")) {
    const tableName = name.slice("delete_".length);
    if (!DELETABLE_TABLES.has(tableName)) {
      throw new GraphQLPartitionError(
        403,
        `Mutation "${name}" is not permitted`,
      );
    }
    injectWhereOnField(fieldNode, tableName, ctx);
    scopeNestedSelectionSet(fieldNode.selectionSet, ctx, new Set());
    return;
  }

  // Fail closed on any unrecognized mutation root field
  throw new GraphQLPartitionError(403, `Mutation "${name}" is not permitted`);
}

async function enforceSingleGraphQLPayload(
  payload,
  {
    userId,
    allowedTeamIds,
    allowedDatasourceIds,
    allowedBranchIds,
    lookupOwnership = defaultLookupRecordOwnership,
    readOnly = false,
  },
) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new GraphQLPartitionError(400, "Invalid GraphQL request payload");
  }
  const { query, variables: rawVariables, operationName } = payload;
  if (typeof query !== "string" || query.trim().length === 0) {
    throw new GraphQLPartitionError(400, "GraphQL query string is required");
  }
  if (
    rawVariables !== undefined &&
    rawVariables !== null &&
    (typeof rawVariables !== "object" || Array.isArray(rawVariables))
  ) {
    throw new GraphQLPartitionError(400, "GraphQL variables must be an object");
  }

  let doc;
  try {
    doc = cloneAst(parse(query));
  } catch (err) {
    throw new GraphQLPartitionError(
      400,
      `Invalid GraphQL syntax: ${err?.message || "parse error"}`,
    );
  }

  const operations = [];
  const fragments = new Map();
  for (const def of doc.definitions || []) {
    if (def.kind === Kind.OPERATION_DEFINITION) {
      operations.push(def);
    } else if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def);
    }
  }

  if (operations.length === 0) {
    throw new GraphQLPartitionError(400, "GraphQL document has no operations");
  }

  let selectedOp;
  if (operationName != null) {
    const matches = operations.filter(
      (op) => op.name?.value === operationName,
    );
    if (matches.length !== 1) {
      throw new GraphQLPartitionError(
        400,
        `Operation "${operationName}" not found or ambiguous`,
      );
    }
    selectedOp = matches[0];
  } else {
    if (operations.length > 1) {
      throw new GraphQLPartitionError(
        400,
        "operationName is required when document contains multiple operations",
      );
    }
    selectedOp = operations[0];
  }

  if (
    selectedOp.operation !== "query" &&
    selectedOp.operation !== "mutation"
  ) {
    throw new GraphQLPartitionError(
      403,
      `Operation type "${selectedOp.operation}" is not permitted over HTTP`,
    );
  }

  if (readOnly && selectedOp.operation === "mutation") {
    throw new GraphQLPartitionError(
      403,
      "Mutations are not permitted with a read-only MCP token",
    );
  }

  // Reject prototype-polluting variable names ($__proto__, $constructor,
  // $prototype) anywhere in the document AST or variables payload before
  // resolving/mutating variables.
  assertNoForbiddenVariablesInAst(doc);

  const variables = cloneVariablesSafe(rawVariables);
  const varDefaults = new Map();
  for (const varDef of selectedOp.variableDefinitions || []) {
    const varName = varDef.variable.name.value;
    assertSafeVariableName(varName);
    if (varDef.defaultValue) {
      varDefaults.set(
        varName,
        resolveValueNode(varDef.defaultValue, Object.create(null), new Map()),
      );
    }
  }

  const ctx = {
    userId,
    allowedTeamIds:
      allowedTeamIds instanceof Set ? allowedTeamIds : new Set(allowedTeamIds),
    allowedDatasourceIds:
      allowedDatasourceIds instanceof Set
        ? allowedDatasourceIds
        : new Set(allowedDatasourceIds),
    allowedBranchIds:
      allowedBranchIds instanceof Set
        ? allowedBranchIds
        : new Set(allowedBranchIds),
    lookupOwnership,
    ownershipCache: new Map(),
    fragments,
    usedFragments: new Set(),
    variables,
    varDefaults,
    wrappedBoolExpVars: new Map(),
    rewrittenFields: new WeakSet(),
  };

  if (ctx.allowedTeamIds.size === 0) {
    throw new GraphQLPartitionError(
      403,
      "Access denied: active partition has no authorized teams",
    );
  }

  const rootFields = expandRootSelections(selectedOp.selectionSet, ctx);
  if (rootFields.length === 0) {
    throw new GraphQLPartitionError(400, "Operation has empty selection set");
  }

  for (const field of rootFields) {
    if (selectedOp.operation === "query") {
      await handleQueryRootField(field, ctx);
    } else {
      await handleMutationRootField(field, ctx);
    }
  }

  // Emit ONLY the validated operation + fragments it actually references so
  // Hasura can never execute an unvalidated sibling operation.
  const prunedDoc = {
    kind: Kind.DOCUMENT,
    definitions: [
      selectedOp,
      ...[...ctx.usedFragments].map((n) => fragments.get(n)).filter(Boolean),
    ],
  };

  const out = {
    ...payload,
    query: print(prunedDoc),
  };
  if (Object.keys(ctx.variables).length > 0 || rawVariables !== undefined) {
    out.variables = finalizeVariablesObject(ctx.variables);
  }
  return out;
}

/**
 * Validate and partition-scope a GraphQL HTTP request body (single object or
 * batched array of operations).
 *
 * @param {object | Array<object>} body
 * @param {{
 *   userId: string,
 *   allowedTeamIds: Set<string> | string[],
 *   allowedDatasourceIds: Set<string> | string[],
 *   allowedBranchIds: Set<string> | string[],
 *   lookupOwnership?: (tableName: string, id: string) => Promise<{exists: boolean, teamIds: string[], userId?: string|null}>,
 * }} scope
 * @returns {Promise<object | Array<object>>}
 */
export async function enforceGraphQLPartition(body, scope) {
  if (Array.isArray(body)) {
    if (body.length === 0) {
      throw new GraphQLPartitionError(400, "Empty GraphQL batch request");
    }
    const out = [];
    for (const item of body) {
      out.push(await enforceSingleGraphQLPayload(item, scope));
    }
    return out;
  }
  return enforceSingleGraphQLPayload(body, scope);
}
