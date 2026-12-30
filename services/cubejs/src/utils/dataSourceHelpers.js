import { createHash } from "crypto";

import { publishCacheInvalidation } from "./cacheInvalidationPubSub.js";
import { fetchGraphQL } from "./graphql.js";
import { normalizePartition } from "./partitionScope.js";
import { fetchWorkOSUserProfile } from "./workosAuth.js";
import { emitModelEvent } from "./eventEmitter.js";
import { requireOwnerOrAdmin } from "./requireOwnerOrAdmin.js";

// --- WorkOS/FraiOS identity mapping cache: keyed by `${externalId}:${partition}:${teamRole}`, 5min TTL ---
// Stores { userId, membershipVerified, time } to avoid re-reconciling membership on every cache miss
// while ensuring org/partition switches or role upgrades (e.g. teamRole='admin') re-run ensureTeamMembership.
const workosSubCache = new Map();
const WORKOS_SUB_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const WORKOS_SUB_CACHE_MAX_SIZE = 1000;

export function buildWorkosSubCacheKey(externalId, partition, teamRole = "") {
  const normalizedPartition = normalizePartition(partition) || "";
  return `${externalId}:${normalizedPartition}:${teamRole || ""}`;
}

// Singleflight map: dedup concurrent provision calls for the same identity+partition+role key
const inflightProvisions = new Map();

// Listing routes (meta-all, discover) read every model's code. They decide no
// authority, so one read serves a user for 30 s; authority paths call findUser.
const MODEL_CODE_TTL_MS = 30_000;
const modelCodeReads = new Map();

export function getWorkosSubCacheEntry(sub) {
  const entry = workosSubCache.get(sub);
  if (!entry) return null;
  if (Date.now() - entry.time > WORKOS_SUB_CACHE_TTL) {
    workosSubCache.delete(sub);
    return null;
  }
  return entry;
}

export function setWorkosSubCacheEntry(sub, userId, membershipVerified = false) {
  if (workosSubCache.size >= WORKOS_SUB_CACHE_MAX_SIZE) {
    const oldest = workosSubCache.keys().next().value;
    workosSubCache.delete(oldest);
  }
  workosSubCache.set(sub, { userId, membershipVerified, time: Date.now() });
}

export function invalidateWorkosSubCache(sub, opts = {}) {
  if (sub) {
    workosSubCache.delete(sub);
    const prefix = `${sub}:`;
    for (const key of workosSubCache.keys()) {
      if (typeof key === "string" && key.startsWith(prefix)) {
        workosSubCache.delete(key);
      }
    }
  } else {
    workosSubCache.clear();
  }
  if (opts.broadcast !== false) {
    void publishCacheInvalidation({ type: "workos", sub: sub || null });
  }
}

export function invalidateUserCache(userId, opts = {}) {
  if (userId) {
    modelCodeReads.delete(userId);
    for (const [key, entry] of workosSubCache.entries()) {
      if (entry?.userId === userId) {
        workosSubCache.delete(key);
      }
    }
  } else {
    modelCodeReads.clear();
    workosSubCache.clear();
  }
  if (opts.broadcast !== false) {
    void publishCacheInvalidation({ type: "user", userId: userId || null });
  }
}

const sourceFragment = `
  id
  name
  db_type
  db_params
  team_id
`;

const modelsFragment = `
  id
  name
  code
  checksum
`;

const branchesFragment = `
  id
  name
  status
`;

const membersFragment = `
  members {
    id
    team_id
    properties
    team {
      id
      settings
    }
    member_roles {
      id
      team_role
      access_list {
        config
      }
    }
  }
`;

const versionsFragment = `
  versions (limit: 1, order_by: {created_at: desc}) {
    id
    dataschemas {
      ${modelsFragment}
    }
  }
`;

const activeBranchModelsFragment = `
  branches(where: {status: {_eq: active}}) {
    ${branchesFragment}
    ${versionsFragment}
  }
`;

const selectedBranchModelsFragment = `
  branches_by_pk(id: $branchId) {
    ${branchesFragment}
    ${versionsFragment}
  }
`;

const userQuery = `
  query ($userId: uuid!, $includeModelCode: Boolean!) {
    members(where: {user_id: {_eq: $userId}}) {
      id
      team_id
      properties
      team {
        name
        settings
        datasources {
          ${sourceFragment}
          branches {
            ${branchesFragment}
            versions(limit: 1, order_by: {created_at: desc}) {
              id
              dataschemas {
                id
                name
                checksum
                code @include(if: $includeModelCode)
              }
            }
          }
        }
      }
      member_roles {
        id
        team_role
        access_list {
          config
        }
      }
    }
  }
`;

// The scheduler runs this every interval for every datasource, so it carries
// model ids and checksums only; model code is read once per version
// (versionModelCodeQuery). The checksum (set by a trigger on every insert and
// update) gives the scheduler the same schemaVersion as the API pods.
const sourcesQuery = `
  {
    datasources {
      ${sourceFragment}
      branches(where: {status: {_eq: active}}) {
        ${branchesFragment}
        versions (limit: 1, order_by: {created_at: desc}) {
          id
          dataschemas {
            id
            name
            checksum
          }
        }
      }
    }
  }
`;

const versionModelCodeQuery = `
  query ($versionId: uuid!) {
    dataschemas(where: {version_id: {_eq: $versionId}}) {
      id
      name
      code
    }
  }
`;

const branchSchemasQuery = `
  query ($branchId: uuid!) {
    ${selectedBranchModelsFragment}
  }
`;

// The one version insert: returns the new rows so callers can report the
// ids of the files they just wrote.
const insertVersionMutation = `
  mutation ($object: versions_insert_input!) {
    insert_versions_one(object: $object) {
      id
      dataschemas {
        id
        name
        checksum
        version_id
      }
    }
  }
`;

const sqlCredentialsQuery = `
  query ($username: String!) {
    sql_credentials(where: {username: {_eq: $username}}) {
      id
      user_id
      user {
        ${membersFragment}
      }
      password
      username
      access_list_id
      access_list {
        config
      }
      datasource {
        ${sourceFragment}
        ${activeBranchModelsFragment}
      }
    }
  }
`;

const dataschemasQuery = `
  query GetSchemas($_in: [uuid!]) {
    dataschemas(where: {id: {_in: $_in}}) {
      code
      name
      id
    }
  }
`;

const versionDataschemasQuery = `
  query VersionDataschemas($versionId: uuid!) {
    dataschemas(where: {version_id: {_eq: $versionId}}) {
      id
      name
      code
      checksum
    }
  }
`;

const versionBranchQuery = `
  query VersionBranch($versionId: uuid!) {
    versions_by_pk(id: $versionId) {
      id
      branch_id
      branch {
        id
        status
        datasource_id
        datasource {
          id
          team_id
        }
      }
    }
  }
`;

export const findUserWithModelCode = (userId) => {
  const hit = modelCodeReads.get(userId);
  if (hit && Date.now() - hit.at < MODEL_CODE_TTL_MS) return hit.read;
  const read = findUser({ userId, includeModelCode: true });
  modelCodeReads.set(userId, { at: Date.now(), read });
  read.catch(() => modelCodeReads.delete(userId));
  if (modelCodeReads.size > 500) modelCodeReads.delete(modelCodeReads.keys().next().value);
  return read;
};

export const findUser = async ({ userId, includeModelCode = true }) => {
  const res = await fetchGraphQL(userQuery, { userId, includeModelCode });
  const members = res?.data?.members;
  if (res?.errors?.length || !Array.isArray(members)) {
    throw new Error("User scope could not be resolved completely");
  }

  // Aggregate datasources from all team memberships
  const dataSourcesMap = new Map();
  members.forEach((member) => {
    const teamDatasources = member?.team?.datasources || [];
    teamDatasources.forEach((ds) => {
      // Use Map to dedupe by datasource id
      if (!dataSourcesMap.has(ds.id)) {
        dataSourcesMap.set(ds.id, ds);
      }
    });
  });

  const dataSources = Array.from(dataSourcesMap.values());

  return { dataSources, members };
};

/**
 * Authorise access to `branchId` on `dataSourceId`: the branch must belong to
 * that datasource and the datasource must be visible to the caller (team
 * membership, via findUser). Unless `readOnly`, the caller must also be
 * owner/admin of the datasource's team (the row-type pipeline identity is
 * provisioned as admin). Used by routes that read or write through the admin
 * secret, where this is the only gate.
 *
 * Never throws.
 *
 * @returns {Promise<null | {status:number, code:string, message:string}>}
 */
export const authorizeBranchAccess = async ({
  userId,
  dataSourceId,
  branchId,
  readOnly = false,
  allowedTeamIds = null,
}) => {
  const teamFilter =
    allowedTeamIds instanceof Set
      ? allowedTeamIds
      : Array.isArray(allowedTeamIds)
        ? new Set(allowedTeamIds)
        : null;
  const lookup = (user) =>
    user?.dataSources?.find(
      (ds) =>
        ds.id === dataSourceId &&
        (!teamFilter || teamFilter.has(ds.team_id)) &&
        (ds.branches || []).some((b) => b.id === branchId)
    );

  let user;
  let dataSource;
  try {
    user = await findUser({ userId });
    dataSource = lookup(user);
    if (!dataSource) {
      // A branch created moments ago may not be in the cached scope yet.
      invalidateUserCache(userId);
      user = await findUser({ userId });
      dataSource = lookup(user);
    }
  } catch (err) {
    return {
      status: 503,
      code: "hasura_unavailable",
      message: err?.message || "Hasura unavailable",
    };
  }
  if (!dataSource) {
    return {
      status: 404,
      code: "branch_not_found",
      message: `Branch "${branchId}" not found on this datasource`,
    };
  }
  if (!readOnly && !requireOwnerOrAdmin(user, dataSource.team_id)) {
    return {
      status: 403,
      code: "owner_or_admin_required",
      message: "Owner or admin role required to write models",
    };
  }
  return null;
};

export const findSqlCredentials = async (username) => {
  const res = await fetchGraphQL(sqlCredentialsQuery, { username });
  const sqlCredentials = res?.data?.sql_credentials?.[0];

  return sqlCredentials;
};

export const getDataSources = async () => {
  let res = await fetchGraphQL(sourcesQuery);
  res = res?.data?.datasources;

  return res;
};

export const getVersionModelCode = async (versionId) => {
  const res = await fetchGraphQL(versionModelCodeQuery, { versionId });
  return res?.data?.dataschemas || [];
};

/**
 * Legacy `versions_insert_input`-shaped entry point (generate-models,
 * smart-generate, reconcile-team) over {@link commitVersionFiles}. Keeps its
 * contract: throws (status 503) on Hasura errors, returns `{id}`.
 */
export const createDataSchema = async ({
  authToken,
  emit,
  branch_id,
  user_id,
  checksum,
  origin,
  dataschemas,
}) => {
  const files = dataschemas?.data || [];
  const res = await commitVersionFiles({
    branchId: branch_id,
    userId: user_id,
    datasourceId: files[0]?.datasource_id,
    files,
    origin,
    checksum,
    authToken,
    emit,
  });
  if (res.errors) {
    const error = new Error(JSON.stringify(res.errors));
    error.status = 503;
    throw error;
  }
  return { id: res.newVersionId };
};

export const findDataSchemas = async ({ branchId, authToken }) => {
  const res = await fetchGraphQL(branchSchemasQuery, { branchId }, authToken);

  const dataSchemas =
    res?.data?.branches_by_pk?.versions?.[0]?.dataschemas || [];

  return dataSchemas;
};

export const findDataSchemasByIds = async ({ ids, expectedChecksums }) => {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id)) {
    throw new Error("Model file IDs could not be resolved");
  }
  if (ids.length === 0) return [];
  const res = await fetchGraphQL(dataschemasQuery, { _in: ids });
  const dataSchemas = res?.data?.dataschemas;
  if (
    res?.errors?.length ||
    !Array.isArray(dataSchemas) ||
    ids.some((id) => !dataSchemas.some((schema) => schema?.id === id))
  ) {
    throw new Error("Model files could not be resolved completely");
  }
  if (
    expectedChecksums &&
    dataSchemas.some(
      (schema) =>
        expectedChecksums[schema.id] != null &&
        (typeof schema.code !== "string" ||
          createHash("md5")
            .update(`${schema.name || ""}-${schema.code}`)
            .digest("hex") !== expectedChecksums[schema.id]),
    )
  ) {
    throw new Error("Model files changed during scope resolution");
  }
  return dataSchemas;
};

/**
 * Load every dataschema attached to a single version.
 * Returns `[{id, name, code, checksum}]`.
 */
export const findVersionDataschemas = async ({ versionId }) => {
  const res = await fetchGraphQL(versionDataschemasQuery, { versionId });
  return res?.data?.dataschemas || [];
};

/**
 * Resolve the branch + datasource ownership of a version in one query.
 * Returns `{versionId, branchId, branchStatus, datasourceId, teamId}`
 * or `null` if the version does not exist / the caller cannot see it.
 */
export const findVersionBranch = async ({ versionId }) => {
  const res = await fetchGraphQL(versionBranchQuery, { versionId });
  const row = res?.data?.versions_by_pk;
  if (!row) return null;
  return {
    versionId: row.id,
    branchId: row.branch_id,
    branchStatus: row.branch?.status,
    datasourceId: row.branch?.datasource_id || row.branch?.datasource?.id,
    teamId: row.branch?.datasource?.team_id,
  };
};

/**
 * THE server-side write of a model version: insert a new version on
 * `branchId` holding exactly `files` (`[{name, code}]`). Every model change
 * goes through a new version so the previous one stays restorable;
 * `versions_flip_is_current_trg` makes the new row current.
 *
 * `authToken` (a caller's minted Hasura token) makes the user-role
 * permission policies apply at the database layer too; without it the admin
 * secret is used. `origin` defaults to the column default ('user');
 * `checksum` defaults to an md5 over the sorted files. On success the
 * caller's cached user scope is dropped so its next request resolves the new
 * version, and — when `emit` carries tenant attribution — `Model Saved` is
 * emitted.
 *
 * Returns `{newVersionId, dataschemas}` on success, `{errors}` on any Hasura
 * permission/constraint failure so the caller can map the extensions.code via
 * mapHasuraErrorCode().
 */
export const commitVersionFiles = async ({
  branchId,
  userId,
  datasourceId,
  files,
  origin,
  checksum,
  sourceVersionId = null,
  authToken,
  emit,
}) => {
  // The `set_public_dataschemas_checksum` BEFORE-INSERT trigger computes
  // dataschema-level checksums; we do NOT set one here or Hasura's insert
  // permission rejects the extra column.
  const data = files.map((row) => ({
    name: row.name,
    code: row.code,
    user_id: userId,
    datasource_id: datasourceId,
  }));

  // Version-level checksum: md5 over the concatenated dataschema codes in
  // a stable order. Matches the `version.checksum` NOT NULL constraint.
  const versionChecksum =
    checksum ||
    md5OfCode(
      [...files]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((r) => `${r.name}:${r.code || ""}`)
        .join("\n")
    );

  const object = {
    branch_id: branchId,
    user_id: userId,
    checksum: versionChecksum,
    dataschemas: { data },
  };
  if (origin) object.origin = origin;
  if (sourceVersionId) object.source_version_id = sourceVersionId;

  const res = await fetchGraphQL(
    insertVersionMutation,
    { object },
    authToken,
    { preserveErrors: true }
  );

  if (res?.errors) {
    return { errors: res.errors };
  }

  const row = res?.data?.insert_versions_one;
  if (!row?.id) {
    return {
      errors: [
        { message: "insert_versions_one returned no id", extensions: {} },
      ],
    };
  }

  invalidateUserCache(userId);

  // 099 T087 (FR-091): `Model Saved` persistence fact. Fire-and-forget;
  // never throws / never blocks (FR-007). The pure editor save (raw GraphQL
  // straight to Hasura) does not pass through here — it is covered by a Hasura
  // event trigger (T087, tables.yaml), a separate mechanism.
  if (emit) {
    emitModelEvent({
      event: "Model Saved",
      accountId: emit.accountId ?? null,
      partition: emit.partition ?? null,
      userId: emit.userId ?? null,
      modelId: row.id,
      status: "ok",
      properties: { branch_id: branchId ?? null, origin: origin ?? "save" },
    });
  }

  return { newVersionId: row.id, dataschemas: row.dataschemas || [] };
};

/**
 * Insert a new version on `branchId` whose dataschemas are byte-identical
 * clones of `toVersionId`'s dataschemas. FR-013 / FR-013a:
 *  - only dataschemas are cloned (no explorations/alerts/alerts),
 *  - the new row uses `origin: 'rollback'` and records
 *    `source_version_id = toVersionId`.
 *
 * Returns `{newVersionId, clonedDataschemaCount}` on success,
 * `{errors}` on any Hasura permission/constraint failure.
 */
export const rollbackVersion = async ({
  branchId,
  toVersionId,
  userId,
  datasourceId,
  authToken,
}) => {
  const originals = await findVersionDataschemas({ versionId: toVersionId });
  const res = await commitVersionFiles({
    branchId,
    userId,
    datasourceId,
    files: originals,
    origin: "rollback",
    sourceVersionId: toVersionId,
    authToken,
  });
  if (res.errors) return res;
  return {
    newVersionId: res.newVersionId,
    clonedDataschemaCount: originals.length,
  };
};

function md5OfCode(code) {
  return createHash("md5").update(String(code)).digest("hex");
}

// --- Identity resolution functions (T007) ---

const findAccountByWorkosIdQuery = `
  query FindAccountByWorkosId($workos_user_id: String!) {
    accounts: auth_accounts(where: { workos_user_id: { _eq: $workos_user_id } }, limit: 1) {
      id
      user_id
      email
      workos_user_id
    }
  }
`;

const findAccountByEmailQuery = `
  query FindAccountByEmail($email: citext!) {
    accounts: auth_accounts(where: { email: { _eq: $email } }, limit: 1) {
      id
      user_id
      email
      workos_user_id
    }
  }
`;

const backfillWorkosIdMutation = `
  mutation BackfillWorkosId($id: uuid!, $workos_user_id: String!) {
    update_auth_accounts_by_pk(pk_columns: { id: $id }, _set: { workos_user_id: $workos_user_id }) {
      id
    }
  }
`;

export async function findAccountByWorkosId(workosUserId) {
  const result = await fetchGraphQL(findAccountByWorkosIdQuery, {
    workos_user_id: workosUserId,
  });
  return result.data?.accounts?.[0] || null;
}

export async function findAccountByEmail(email) {
  const result = await fetchGraphQL(findAccountByEmailQuery, { email });
  return result.data?.accounts?.[0] || null;
}

export async function backfillWorkosId(accountId, workosUserId) {
  await fetchGraphQL(backfillWorkosIdMutation, {
    id: accountId,
    workos_user_id: workosUserId,
  });
}

// --- JIT Provisioning (T009) ---
// NOTE: team derivation logic duplicated in services/{actions,cubejs} — keep in sync

const CONSUMER_DOMAINS = [
  "gmail.com",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "icloud.com",
  "aol.com",
  "protonmail.com",
  "live.com",
  "msn.com",
  "ymail.com",
  "googlemail.com",
  "me.com",
  "mac.com",
];

function isConsumerDomain(domain) {
  return CONSUMER_DOMAINS.includes(domain.toLowerCase());
}

function deriveTeamName(email, partition) {
  if (partition) {
    return partition.toLowerCase().trim();
  }
  const emailDomain = email.split("@")[1]?.toLowerCase().trim();
  return (isConsumerDomain(emailDomain) ? email : emailDomain)
    .toLowerCase()
    .trim();
}

const findTeamByNameQuery = `
  query FindTeamByName($name: String!) {
    teams(where: { name: { _eq: $name } }, limit: 1) {
      id
      user_id
      settings
    }
  }
`;

const createUserMutation = `
  mutation CreateUser($display_name: String, $avatar_url: String) {
    insert_users_one(object: { display_name: $display_name, avatar_url: $avatar_url }) {
      id
    }
  }
`;

const createAccountMutation = `
  mutation CreateAccount($user_id: uuid!, $email: citext!, $workos_user_id: String!) {
    insert_auth_accounts_one(
      object: {
        user_id: $user_id,
        email: $email,
        workos_user_id: $workos_user_id,
        active: true,
        default_role: "user"
      },
      on_conflict: { constraint: accounts_email_key, update_columns: [workos_user_id] }
    ) {
      id
      user_id
    }
  }
`;

const createTeamMutation = `
  mutation CreateTeam($name: String!, $user_id: uuid!, $settings: jsonb) {
    insert_teams_one(
      object: { name: $name, user_id: $user_id, settings: $settings },
      on_conflict: { constraint: teams_name_unique, update_columns: [] }
    ) {
      id
    }
  }
`;

const createMemberMutation = `
  mutation CreateMember($user_id: uuid!, $team_id: uuid!) {
    insert_members_one(
      object: { user_id: $user_id, team_id: $team_id },
      on_conflict: { constraint: members_user_id_team_id_key, update_columns: [] }
    ) {
      id
    }
  }
`;

const createMemberRoleMutation = `
  mutation CreateMemberRole($member_id: uuid!, $team_role: team_roles_enum!) {
    insert_member_roles_one(
      object: { member_id: $member_id, team_role: $team_role },
      on_conflict: { constraint: member_roles_member_id_team_role_key, update_columns: [] }
    ) {
      id
    }
  }
`;

const findMemberByUserAndTeamQuery = `
  query FindMember($user_id: uuid!, $team_id: uuid!) {
    members(where: { user_id: { _eq: $user_id }, team_id: { _eq: $team_id } }, limit: 1) {
      id
      member_roles { id team_role }
    }
  }
`;

const provisionTeamDatasourcesMutation = `
  mutation ProvisionTeamDatasources($team_id: uuid!) {
    provision_default_datasources(team_id: $team_id) {
      datasources_created
    }
  }
`;

async function findTeamByName(name) {
  const normalized = name.toLowerCase().trim();
  const result = await fetchGraphQL(findTeamByNameQuery, { name: normalized });
  return result.data?.teams?.[0] || null;
}

/**
 * Refuse to join or overwrite an existing team whose `settings.partition` is
 * already bound to a different partition (prevents team-name collision hijack).
 */
function assertTeamPartitionCompatible(team, partition) {
  const expected = normalizePartition(partition);
  const existing = normalizePartition(team?.settings?.partition);
  if (expected && existing && existing !== expected) {
    const error = new Error(
      `403: Team "${team.id}" belongs to partition "${existing}", not "${expected}"`,
    );
    error.status = 403;
    throw error;
  }
}

/**
 * Give a team created here its default datasources, as the Actions flow does
 * in provision.js. Without them every query for the new org fails with "no
 * datasource". Never throws: the login that created the team must still
 * succeed, and the datasource can be added later.
 */
async function provisionTeamDatasources(teamId) {
  try {
    await fetchGraphQL(provisionTeamDatasourcesMutation, { team_id: teamId });
  } catch (err) {
    console.warn(
      `Default datasources not provisioned for team ${teamId}: ${err?.message || err}`
    );
  }
}

/**
 * Ensure a user has membership + role in the org's team.
 * Matches the Actions flow's ensureOrgTeam() in provision.js:230.
 * Handles: existing account with missing membership, or membership with missing role.
 */
async function ensureTeamMembership(userId, email, partition, teamRole = "member") {
  const teamName = deriveTeamName(email, partition);
  let team = await findTeamByName(teamName);

  if (!team) {
    // Team doesn't exist yet — create it with this user as owner
    const initialSettings = partition ? { partition } : {};
    const teamResult = await fetchGraphQL(createTeamMutation, {
      name: teamName,
      user_id: userId,
      settings: Object.keys(initialSettings).length > 0 ? initialSettings : null,
    });
    const teamId = teamResult.data?.insert_teams_one?.id;
    if (teamId) {
      team = { id: teamId };
      await provisionTeamDatasources(teamId);
    } else {
      team = await findTeamByName(teamName);
    }
  }

  if (!team) return; // Can't reconcile without a team
  assertTeamPartitionCompatible(team, partition);

  // Ensure membership exists (on_conflict handles duplicate)
  const memberResult = await fetchGraphQL(createMemberMutation, {
    user_id: userId,
    team_id: team.id,
  });
  let memberId = memberResult.data?.insert_members_one?.id;

  // If on_conflict returned null, membership already exists — look it up
  // and ensure the required role exists (fixes partial provisioning retry;
  // also upgrades an already-provisioned identity when a stronger role is
  // required — cxs2 080: the row-type pipeline needs admin for dataschemas).
  if (!memberId) {
    const existing = await fetchGraphQL(findMemberByUserAndTeamQuery, {
      user_id: userId,
      team_id: team.id,
    });
    const member = existing.data?.members?.[0];
    if (member) {
      memberId = member.id;
      const roles = (member.member_roles || []).map((r) => r.team_role);
      // Role already satisfied — nothing to add.
      if (roles.includes(teamRole) || roles.includes("owner")) return;
      if (teamRole === "member" && roles.length > 0) return;
    }
  }

  if (memberId) {
    await fetchGraphQL(createMemberRoleMutation, {
      member_id: memberId,
      team_role: teamRole,
    });
  }
}

/**
 * Provision a new user from WorkOS JWT payload.
 * Identity resolution chain:
 * 1. Check identity cache for payload.sub
 * 2. DB lookup by workos_user_id
 * 3. Fetch email from WorkOS API, DB lookup by email
 * 4. If email match found, backfill workos_user_id
 * 5. If no account found, create user + account + team + membership + role
 *
 * @param {Object} workosPayload - Verified WorkOS JWT payload
 * @returns {Promise<string>} userId
 */
export async function provisionUserFromWorkOS(workosPayload) {
  const sub = workosPayload.sub;
  const partition = workosPayload.partition;
  const normalizedPartition =
    typeof partition === "string" ? partition.trim().toLowerCase() : "";
  const cacheKey = `${sub}:${normalizedPartition}:`;

  // Step 1: Check identity cache (keyed by externalId:partition:teamRole)
  const cached = getWorkosSubCacheEntry(cacheKey);
  if (cached) return cached.userId;

  // Singleflight: dedup concurrent provision calls for the same identity+partition
  let inflight = inflightProvisions.get(cacheKey);
  if (inflight) return inflight;

  const provision = _provisionUserFromWorkOS(sub, partition, cacheKey).finally(() =>
    inflightProvisions.delete(cacheKey),
  );
  inflightProvisions.set(cacheKey, provision);
  return provision;
}

async function _provisionUserFromWorkOS(
  sub,
  partition,
  cacheKey = buildWorkosSubCacheKey(sub, partition, ""),
) {
  // Re-check cache after acquiring singleflight (another request may have filled it)
  const cached = getWorkosSubCacheEntry(cacheKey);
  if (cached) return cached.userId;

  // Step 2: DB lookup by workos_user_id
  let account = await findAccountByWorkosId(sub);
  if (account) {
    // Ensure membership exists in org team (matches Actions ensureOrgTeam)
    await ensureTeamMembership(account.user_id, account.email, partition);
    setWorkosSubCacheEntry(cacheKey, account.user_id, true);
    return account.user_id;
  }

  // Step 3: Fetch email from WorkOS API
  const profile = await fetchWorkOSUserProfile(sub);

  // Step 4: DB lookup by email
  account = await findAccountByEmail(profile.email);
  if (account) {
    // Backfill workos_user_id if missing
    if (!account.workos_user_id) {
      await backfillWorkosId(account.id, sub);
    }
    // Ensure membership exists in org team (matches Actions ensureOrgTeam)
    await ensureTeamMembership(account.user_id, profile.email, partition);
    setWorkosSubCacheEntry(cacheKey, account.user_id, true);
    return account.user_id;
  }

  // Step 5: Create new user, account, team, membership, role
  try {
    const displayName =
      [profile.firstName, profile.lastName].filter(Boolean).join(" ") ||
      profile.email;

    // Create user
    const userResult = await fetchGraphQL(createUserMutation, {
      display_name: displayName,
      avatar_url: profile.profilePictureUrl || null,
    });
    const userId = userResult.data?.insert_users_one?.id;
    if (!userId) {
      const error = new Error("503: Unable to provision user");
      error.status = 503;
      throw error;
    }

    // Create account (on_conflict: accounts_email_key)
    await fetchGraphQL(createAccountMutation, {
      user_id: userId,
      email: profile.email,
      workos_user_id: sub,
    });

    // Find or create team (on_conflict: teams_name_unique)
    const teamName = deriveTeamName(profile.email, partition);
    let team = await findTeamByName(teamName);
    let isTeamCreator = false;

    if (!team) {
      const initialSettings = partition ? { partition } : {};
      const teamResult = await fetchGraphQL(createTeamMutation, {
        name: teamName,
        user_id: userId,
        settings:
          Object.keys(initialSettings).length > 0 ? initialSettings : null,
      });

      const teamId = teamResult.data?.insert_teams_one?.id;
      if (teamId) {
        team = { id: teamId };
        isTeamCreator = true;
        await provisionTeamDatasources(teamId);
      } else {
        // on_conflict returned null — team was created concurrently, re-fetch
        team = await findTeamByName(teamName);
      }
    }

    if (!team) {
      const error = new Error("503: Unable to provision user");
      error.status = 503;
      throw error;
    }
    assertTeamPartitionCompatible(team, partition);

    // Create membership (on_conflict: members_user_id_team_id_key)
    const memberResult = await fetchGraphQL(createMemberMutation, {
      user_id: userId,
      team_id: team.id,
    });
    let memberId = memberResult.data?.insert_members_one?.id;

    // If on_conflict returned null, membership exists — look up the ID
    // to ensure member role exists (retry-safety for partial provisioning)
    if (!memberId) {
      const existing = await fetchGraphQL(findMemberByUserAndTeamQuery, {
        user_id: userId,
        team_id: team.id,
      });
      const member = existing.data?.members?.[0];
      memberId = member?.id;
      // If role already exists, skip creation
      if (member?.member_roles?.length > 0) memberId = null;
    }

    // Create member role (on_conflict: member_roles_member_id_team_role_key)
    if (memberId) {
      await fetchGraphQL(createMemberRoleMutation, {
        member_id: memberId,
        team_role: isTeamCreator ? "owner" : "member",
      });
    }

    // Cache ONLY on full success (FR-013), mark membership verified
    setWorkosSubCacheEntry(cacheKey, userId, true);
    return userId;
  } catch (err) {
    // Do NOT cache on failure — let next request retry
    if (err.status) throw err;
    const error = new Error("503: Unable to provision user");
    error.status = 503;
    throw error;
  }
}
/**
 * Provision a user from a FraiOS JWT payload.
 * Identity resolution chain (simplified vs WorkOS — email is in JWT):
 * 1. Check identity cache keyed by `${userId}:${partition}:${teamRole}`
 * 2. DB lookup by email
 * 3. If found → ensure team membership using partition → cache and return
 * 4. If not found → JIT provision: create user, account, team, membership, role
 *
 * @param {Object} fraiosPayload - Verified FraiOS JWT payload
 * @returns {Promise<string>} Synmetrix userId (UUID)
 */
export async function provisionUserFromFraiOS(fraiosPayload) {
  const externalId = fraiosPayload.userId;
  const email = fraiosPayload.email;
  const partition = fraiosPayload.partition;
  // cxs2 080 (research D7): the row-type pipeline/agent identities write
  // dataschemas/versions through the graphql surface — that requires the
  // admin team role (dataschemas select/update perms are owner/admin-only).
  const teamRole =
    fraiosPayload.provider === "row-type-pipeline" ? "admin" : "member";
  const normalizedPartition =
    typeof partition === "string" ? partition.trim().toLowerCase() : "";
  const cacheKey = `${externalId}:${normalizedPartition}:${teamRole || ""}`;

  // Step 1: Check identity cache (reuses workosSubCache, keyed by externalId:partition:teamRole)
  const cached = getWorkosSubCacheEntry(cacheKey);
  if (cached) return cached.userId;

  // Singleflight dedup
  let inflight = inflightProvisions.get(cacheKey);
  if (inflight) return inflight;

  const provision = _provisionUserFromFraiOS(
    externalId,
    email,
    partition,
    teamRole,
    cacheKey,
  ).finally(() => inflightProvisions.delete(cacheKey));
  inflightProvisions.set(cacheKey, provision);
  return provision;
}

async function _provisionUserFromFraiOS(
  externalId,
  email,
  partition,
  teamRole = "member",
  cacheKey = buildWorkosSubCacheKey(externalId, partition, teamRole),
) {
  // Re-check cache after acquiring singleflight
  const cached = getWorkosSubCacheEntry(cacheKey);
  if (cached) return cached.userId;

  // Step 2: DB lookup by email
  const account = await findAccountByEmail(email);
  if (account) {
    await ensureTeamMembership(account.user_id, email, partition, teamRole);
    setWorkosSubCacheEntry(cacheKey, account.user_id, true);
    return account.user_id;
  }

  // Step 3: JIT provision — create user, account, team, membership, role
  try {
    const displayName = email.split("@")[0] || email;

    const userResult = await fetchGraphQL(createUserMutation, {
      display_name: displayName,
      avatar_url: null,
    });
    const userId = userResult.data?.insert_users_one?.id;
    if (!userId) {
      const error = new Error("503: Unable to provision user");
      error.status = 503;
      throw error;
    }

    // Create account (on_conflict: accounts_email_key)
    await fetchGraphQL(createAccountMutation, {
      user_id: userId,
      email,
      workos_user_id: `fraios:${externalId}`,
    });

    // Find or create team using partition
    const teamName = deriveTeamName(email, partition);
    let team = await findTeamByName(teamName);
    let isTeamCreator = false;

    if (!team) {
      const initialSettings = partition ? { partition } : {};
      const teamResult = await fetchGraphQL(createTeamMutation, {
        name: teamName,
        user_id: userId,
        settings:
          Object.keys(initialSettings).length > 0 ? initialSettings : null,
      });

      const teamId = teamResult.data?.insert_teams_one?.id;
      if (teamId) {
        team = { id: teamId };
        isTeamCreator = true;
        await provisionTeamDatasources(teamId);
      } else {
        team = await findTeamByName(teamName);
      }
    }

    if (!team) {
      const error = new Error("503: Unable to provision user");
      error.status = 503;
      throw error;
    }
    assertTeamPartitionCompatible(team, partition);

    const memberResult = await fetchGraphQL(createMemberMutation, {
      user_id: userId,
      team_id: team.id,
    });
    let memberId = memberResult.data?.insert_members_one?.id;

    if (!memberId) {
      const existing = await fetchGraphQL(findMemberByUserAndTeamQuery, {
        user_id: userId,
        team_id: team.id,
      });
      const member = existing.data?.members?.[0];
      memberId = member?.id;
      if (member?.member_roles?.length > 0) memberId = null;
    }

    if (memberId) {
      await fetchGraphQL(createMemberRoleMutation, {
        member_id: memberId,
        team_role: isTeamCreator ? "owner" : teamRole,
      });
    }

    setWorkosSubCacheEntry(cacheKey, userId, true);
    return userId;
  } catch (err) {
    if (err.status) throw err;
    const error = new Error("503: Unable to provision user");
    error.status = 503;
    throw error;
  }
}
