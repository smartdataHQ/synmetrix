import { describe, it, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from "jose";

const TEST_TOKEN_SECRET = "test-fraios-secret-key-at-least-32-chars!!";
const TEST_JWT_KEY = "test-hasura-jwt-secret-key-at-least-32-chars!!";
process.env.TOKEN_SECRET = TEST_TOKEN_SECRET;
process.env.JWT_KEY = TEST_JWT_KEY;
process.env.JWT_ALGORITHM = "HS256";
process.env.JWT_CLAIMS_NAMESPACE = "hasura";
process.env.JWT_EXPIRES_IN = "15";
process.env.INGRESSION_HOST = "";

// --- Shared mock state ---
const TEAM_A = "11111111-1111-4111-8111-111111111111";
const TEAM_B = "22222222-2222-4222-8222-222222222222";
const DS_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DS_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BR_A = "aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BR_B = "bbbb2222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VER_A1 = "aaaa0001-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VER_A2 = "aaaa0002-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VER_B1 = "bbbb0001-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VER_B2 = "bbbb0002-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const FILE_A = "aaaa9999-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FILE_B = "bbbb9999-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER_MULTI = "99999999-9999-4999-8999-999999999991";
const USER_ORG_A_ONLY = "99999999-9999-4999-8999-999999999992";

const SAMPLE_CUBE_A = `cubes:\n  - name: OrgACube\n    sql_table: public.org_a\n    dimensions:\n      - name: id\n        sql: id\n        type: number\n        primary_key: true\n`;
const SAMPLE_CUBE_B = `cubes:\n  - name: OrgBCube\n    sql_table: public.org_b\n    dimensions:\n      - name: id\n        sql: id\n        type: number\n        primary_key: true\n`;

function makeTeamMember({
  teamId,
  teamName,
  partition,
  dsId,
  dsName,
  branchId,
  versionId,
  fileId,
  fileName,
  code,
  role = "owner",
}) {
  return {
    id: `member-${teamId}`,
    team_id: teamId,
    properties: {},
    team: {
      id: teamId,
      name: teamName,
      settings: partition !== undefined ? { partition } : {},
      datasources: [
        {
          id: dsId,
          name: dsName,
          db_type: "postgres",
          db_params: { host: "localhost", port: 5432, database: dsName },
          team_id: teamId,
          branches: [
            {
              id: branchId,
              name: "main",
              status: "active",
              versions: [
                {
                  id: versionId,
                  dataschemas: [
                    {
                      id: fileId,
                      name: fileName,
                      code,
                      checksum: `chk-${fileId}`,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    member_roles: [{ id: `role-${teamId}`, team_role: role, access_list: null }],
  };
}

let activeUserMembers = [];
let mockWorkOSVerifyPayload = null;
let findDataSchemasCalls = [];
let auditLogCalls = [];

const fetchGraphQLMock = mock.fn(async (query, variables = {}) => {
  if (query.includes("query_rewrite_rules")) {
    return { data: { query_rewrite_rules: [] } };
  }
  if (query.includes("members(where: {user_id:")) {
    return { data: { members: activeUserMembers } };
  }
  if (query.includes("FindAccountByEmail")) {
    const email = variables.email || "";
    const uid = email.includes("single") ? USER_ORG_A_ONLY : USER_MULTI;
    return { data: { accounts: [{ id: "acc-1", user_id: uid, email }] } };
  }
  if (query.includes("FindAccountByWorkosId")) {
    const uid =
      variables.workos_user_id === "workos-single"
        ? USER_ORG_A_ONLY
        : USER_MULTI;
    return {
      data: {
        accounts: [
          {
            id: "acc-w",
            user_id: uid,
            email: "multi@example.com",
            workos_user_id: variables.workos_user_id,
          },
        ],
      },
    };
  }
  if (query.includes("FindTeamByName")) {
    const tId = variables.name === "org-b" ? TEAM_B : TEAM_A;
    return { data: { teams: [{ id: tId, user_id: USER_MULTI }] } };
  }
  if (query.includes("CreateMember")) {
    return { data: { insert_members_one: null } };
  }
  if (query.includes("FindMember")) {
    return {
      data: { members: [{ id: "m-1", member_roles: [{ team_role: "owner" }] }] },
    };
  }
  if (query.includes("BranchDatasource")) {
    if (variables.branchId === BR_A) {
      return {
        data: {
          branches_by_pk: {
            id: BR_A,
            status: "active",
            datasource: { id: DS_A, team_id: TEAM_A },
          },
        },
      };
    }
    if (variables.branchId === BR_B) {
      return {
        data: {
          branches_by_pk: {
            id: BR_B,
            status: "active",
            datasource: { id: DS_B, team_id: TEAM_B },
          },
        },
      };
    }
    return { data: { branches_by_pk: null } };
  }
  if (query.includes("branches_by_pk(id: $branchId)")) {
    findDataSchemasCalls.push(variables.branchId);
    const schemas =
      variables.branchId === BR_A
        ? [{ id: FILE_A, name: "org_a.yml", code: SAMPLE_CUBE_A, checksum: "chk-a" }]
        : [{ id: FILE_B, name: "org_b.yml", code: SAMPLE_CUBE_B, checksum: "chk-b" }];
    return {
      data: {
        branches_by_pk: {
          id: variables.branchId,
          name: "main",
          status: "active",
          versions: [{ id: "v", dataschemas: schemas }],
        },
      },
    };
  }
  if (query.includes("ResolveTargetDataschema")) {
    if (variables.id === FILE_A) {
      return {
        data: {
          dataschemas_by_pk: {
            id: FILE_A,
            name: "org_a.yml",
            code: SAMPLE_CUBE_A,
            checksum: "chk-a",
            version_id: VER_A1,
            version: {
              id: VER_A1,
              is_current: true,
              branch: {
                id: BR_A,
                status: "active",
                datasource: { id: DS_A, team_id: TEAM_A },
              },
            },
          },
        },
      };
    }
    if (variables.id === FILE_B) {
      return {
        data: {
          dataschemas_by_pk: {
            id: FILE_B,
            name: "org_b.yml",
            code: SAMPLE_CUBE_B,
            checksum: "chk-b",
            version_id: VER_B1,
            version: {
              id: VER_B1,
              is_current: true,
              branch: {
                id: BR_B,
                status: "active",
                datasource: { id: DS_B, team_id: TEAM_B },
              },
            },
          },
        },
      };
    }
    return { data: { dataschemas_by_pk: null } };
  }
  if (query.includes("VersionBranch")) {
    const map = {
      [VER_A1]: { id: VER_A1, branch_id: BR_A, branch: { id: BR_A, status: "active", datasource_id: DS_A, datasource: { id: DS_A, team_id: TEAM_A } } },
      [VER_A2]: { id: VER_A2, branch_id: BR_A, branch: { id: BR_A, status: "active", datasource_id: DS_A, datasource: { id: DS_A, team_id: TEAM_A } } },
      [VER_B1]: { id: VER_B1, branch_id: BR_B, branch: { id: BR_B, status: "active", datasource_id: DS_B, datasource: { id: DS_B, team_id: TEAM_B } } },
      [VER_B2]: { id: VER_B2, branch_id: BR_B, branch: { id: BR_B, status: "active", datasource_id: DS_B, datasource: { id: DS_B, team_id: TEAM_B } } },
    };
    return { data: { versions_by_pk: map[variables.versionId] || null } };
  }
  if (query.includes("VersionDataschemas")) {
    const isB = variables.versionId === VER_B1 || variables.versionId === VER_B2;
    return {
      data: {
        dataschemas: [
          {
            id: isB ? FILE_B : FILE_A,
            name: isB ? "org_b.yml" : "org_a.yml",
            code: isB ? SAMPLE_CUBE_B : SAMPLE_CUBE_A,
            checksum: "chk",
          },
        ],
      },
    };
  }
  if (query.includes("insert_versions_one")) {
    return {
      data: {
        insert_versions_one: {
          id: "ver-new",
          dataschemas: [
            { id: "file-new", name: "org_a.yml", checksum: "chk-new", version_id: "ver-new" },
          ],
        },
      },
    };
  }
  if (query.includes("insert_audit_logs_one")) {
    auditLogCalls.push(variables);
    return { data: { insert_audit_logs_one: { id: "audit-1" } } };
  }
  return { data: {} };
});

mock.module("../graphql.js", {
  namedExports: { fetchGraphQL: fetchGraphQLMock },
});
mock.module("../eventEmitter.js", {
  namedExports: {
    emitModelEvent: mock.fn(),
    emitQueryEvent: mock.fn(),
  },
});

const realWorkosAuth = await import("../workosAuth.js");
mock.module("../workosAuth.js", {
  namedExports: {
    detectTokenType: realWorkosAuth.detectTokenType,
    verifyFraiOSToken: realWorkosAuth.verifyFraiOSToken,
    fetchWorkOSUserProfile: mock.fn(),
    verifyWorkOSToken: mock.fn(async () => {
      if (!mockWorkOSVerifyPayload) {
        const err = new Error("JsonWebTokenError: invalid signature");
        err.status = 403;
        throw err;
      }
      return mockWorkOSVerifyPayload;
    }),
  },
});

const { checkAuth } = await import("../checkAuth.js");
const { default: checkSqlAuth } = await import("../checkSqlAuth.js");
const { mintHasuraToken } = await import("../mintHasuraToken.js");
const {
  findUserWithModelCode,
  getWorkosSubCacheEntry,
  invalidateUserCache,
  invalidateWorkosSubCache,
  setWorkosSubCacheEntry,
} = await import("../dataSourceHelpers.js");
const { teamMatchesPartition } = await import("../partitionScope.js");
const { default: discover } = await import("../../routes/discover.js");
const { default: metaAll } = await import("../../routes/metaAll.js");
const { default: validateInBranch } = await import("../../routes/validateInBranch.js");
const { default: updateDataschema } = await import("../../routes/updateDataschema.js");
const { default: deleteDataschema } = await import("../../routes/deleteDataschema.js");
const { default: versionDiff } = await import("../../routes/versionDiff.js");
const { default: versionRollback } = await import("../../routes/versionRollback.js");
const { default: refreshCompiler } = await import("../../routes/refreshCompiler.js");
const { default: profileTable } = await import("../../routes/profileTable.js");

// --- Token helpers ---
async function signFraiOSHS256(claims) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(TEST_TOKEN_SECRET));
}

function makeFakeWorkOSToken(payload) {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  return res;
}

const memberA = makeTeamMember({
  teamId: TEAM_A,
  teamName: "org-a",
  partition: "org-a",
  dsId: DS_A,
  dsName: "db_a",
  branchId: BR_A,
  versionId: VER_A1,
  fileId: FILE_A,
  fileName: "org_a.yml",
  code: SAMPLE_CUBE_A,
  role: "owner",
});

const memberB = makeTeamMember({
  teamId: TEAM_B,
  teamName: "org-b",
  partition: "org-b",
  dsId: DS_B,
  dsName: "db_b",
  branchId: BR_B,
  versionId: VER_B1,
  fileId: FILE_B,
  fileName: "org_b.yml",
  code: SAMPLE_CUBE_B,
  role: "owner",
});

describe("Active-account partition isolation across CubeJS auth & routes", () => {
  beforeEach(() => {
    activeUserMembers = [memberA, memberB]; // default: multi-org user in Org A & Org B
    mockWorkOSVerifyPayload = null;
    findDataSchemasCalls = [];
    auditLogCalls = [];
    invalidateWorkosSubCache(null);
  });

  // -------------------------------------------------------------------------
  // 1. checkAuth
  // -------------------------------------------------------------------------
  describe("checkAuth", () => {
    it("allows multi-org user with Org A fraiOS token to access Org A datasource", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const req = {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hasura-datasource-id": DS_A,
          "x-hasura-branch-id": BR_A,
        },
      };
      await checkAuth(req);
      assert.equal(req.securityContext.userScope.dataSource.dataSourceId, DS_A);
      assert.deepEqual(req.securityContext.allowedTeamIds, [TEAM_A]);
    });

    it("BLOCKS multi-org user (Org A + Org B) with Org A fraiOS token targeting Org B datasource (403)", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const req = {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hasura-datasource-id": DS_B,
        },
      };
      await assert.rejects(() => checkAuth(req), (err) => {
        assert.equal(err.status, 403);
        assert.match(err.message, /outside the active partition/i);
        return true;
      });
    });

    it("BLOCKS multi-org user with Org A WorkOS token targeting Org B datasource (403)", async () => {
      mockWorkOSVerifyPayload = { sub: "workos-multi", partition: "org-a" };
      const token = makeFakeWorkOSToken(mockWorkOSVerifyPayload);
      const req = {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hasura-datasource-id": DS_B,
        },
      };
      await assert.rejects(() => checkAuth(req), (err) => {
        assert.equal(err.status, 403);
        return true;
      });
    });

    it("BLOCKS hard cross-tenant user (Org A only) targeting Org B datasource (404, no existence oracle)", async () => {
      activeUserMembers = [memberA];
      const token = await signFraiOSHS256({
        userId: "fraios-single",
        email: "single@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const req = {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hasura-datasource-id": DS_B,
        },
      };
      await assert.rejects(() => checkAuth(req), (err) => {
        assert.equal(err.status, 404);
        return true;
      });
    });

    it("FAILS CLOSED (403) when fraiOS JWT is missing partition claim", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
      });
      const req = {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hasura-datasource-id": DS_A,
        },
      };
      await assert.rejects(() => checkAuth(req), (err) => {
        assert.equal(err.status, 403);
        assert.match(err.message, /Partition claim required/i);
        return true;
      });
    });

    it("FAILS CLOSED (403) when WorkOS JWT is missing partition claim", async () => {
      mockWorkOSVerifyPayload = { sub: "workos-multi" };
      const token = makeFakeWorkOSToken(mockWorkOSVerifyPayload);
      const req = {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hasura-datasource-id": DS_A,
        },
      };
      await assert.rejects(() => checkAuth(req), (err) => {
        assert.equal(err.status, 403);
        assert.match(err.message, /Partition claim required/i);
        return true;
      });
    });

    it("FAILS CLOSED (403) when fraiOS partition matches zero teams", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-c",
        partition: "org-c",
      });
      const req = {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hasura-datasource-id": DS_A,
        },
      };
      await assert.rejects(() => checkAuth(req), (err) => {
        assert.equal(err.status, 403);
        return true;
      });
    });

    it("BLOCKS replay of partition-pinned Hasura JWT targeting foreign-partition datasource", async () => {
      const hasuraToken = await mintHasuraToken(USER_MULTI, { partition: "org-a" });
      const req = {
        headers: {
          authorization: `Bearer ${hasuraToken}`,
          "x-hasura-datasource-id": DS_B,
        },
      };
      await assert.rejects(() => checkAuth(req), (err) => {
        assert.equal(err.status, 403);
        return true;
      });
    });

    it("BLOCKS renamed team.name from matching a different partition when settings.partition is set (prevents rename hijack)", async () => {
      activeUserMembers = [
        makeTeamMember({
          teamId: TEAM_B,
          teamName: "org-a", // attacker renamed Org B's team to "org-a"
          partition: "org-b", // authoritative provisioned partition is still "org-b"
          dsId: DS_B,
          dsName: "db_b",
          branchId: BR_B,
          versionId: VER_B1,
          fileId: FILE_B,
          fileName: "org_b.yml",
          code: SAMPLE_CUBE_B,
        }),
      ];
      assert.equal(
        teamMatchesPartition(
          { name: "org-a", settings: { partition: "org-b" } },
          "org-a",
        ),
        false,
      );
      assert.equal(
        teamMatchesPartition(
          { name: "org-a", settings: { partition: "org-b" } },
          "org-b",
        ),
        true,
      );

      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const req = {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hasura-datasource-id": DS_B,
        },
      };
      await assert.rejects(() => checkAuth(req), (err) => {
        assert.equal(err.status, 403);
        return true;
      });
    });

    it("falls back to canonical team.name ONLY when team.settings.partition is absent or blank", async () => {
      assert.equal(
        teamMatchesPartition({ name: "org-a", settings: {} }, "org-a"),
        true,
      );
      assert.equal(
        teamMatchesPartition({ name: "org-a", settings: { partition: "   " } }, "org-a"),
        true,
      );
      assert.equal(
        teamMatchesPartition({ name: "org-a", settings: null }, "org-a"),
        true,
      );

      activeUserMembers = [
        makeTeamMember({
          teamId: TEAM_A,
          teamName: "org-a",
          partition: undefined, // legacy team without settings.partition
          dsId: DS_A,
          dsName: "db_a",
          branchId: BR_A,
          versionId: VER_A1,
          fileId: FILE_A,
          fileName: "org_a.yml",
          code: SAMPLE_CUBE_A,
        }),
        memberB,
      ];
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const req = {
        headers: {
          authorization: `Bearer ${token}`,
          "x-hasura-datasource-id": DS_A,
        },
      };
      await checkAuth(req);
      assert.equal(req.securityContext.userScope.dataSource.dataSourceId, DS_A);
    });

    it("preserves legitimate single-org native Hasura HS256 UI tokens without partition claim", async () => {
      activeUserMembers = [memberA];
      const nativeHasuraToken = await mintHasuraToken(USER_ORG_A_ONLY);
      const req = {
        headers: {
          authorization: `Bearer ${nativeHasuraToken}`,
          "x-hasura-datasource-id": DS_A,
        },
      };
      await checkAuth(req);
      assert.equal(req.securityContext.userScope.dataSource.dataSourceId, DS_A);
      assert.equal(req.securityContext.allowedTeamIds, null);
    });
  });

  // -------------------------------------------------------------------------
  // 2. checkSqlAuth (Cube SQL API)
  // -------------------------------------------------------------------------
  describe("checkSqlAuth", () => {
    it("allows Org A fraiOS token to open SQL session on Org A datasource", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const result = await checkSqlAuth({}, DS_A, token);
      assert.equal(result.securityContext.userScope.dataSource.dataSourceId, DS_A);
    });

    it("BLOCKS multi-org Org A fraiOS token from opening SQL session on Org B datasource", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      await assert.rejects(() => checkSqlAuth({}, DS_B, token), (err) => {
        assert.equal(err.status, 403);
        return true;
      });
    });

    it("BLOCKS multi-org Org A WorkOS token from opening SQL session on Org B datasource", async () => {
      mockWorkOSVerifyPayload = { sub: "workos-multi", partition: "org-a" };
      const token = makeFakeWorkOSToken(mockWorkOSVerifyPayload);
      await assert.rejects(() => checkSqlAuth({}, DS_B, token), (err) => {
        assert.equal(err.status, 403);
        return true;
      });
    });

    it("FAILS CLOSED when fraiOS token lacks partition claim on SQL login", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
      });
      await assert.rejects(() => checkSqlAuth({}, DS_A, token), (err) => {
        assert.equal(err.status, 403);
        return true;
      });
    });
  });

  // -------------------------------------------------------------------------
  // 3. /api/v1/discover & /api/v1/meta-all
  // -------------------------------------------------------------------------
  describe("discover & metaAll fail-closed partition filtering", () => {
    it("discover returns ONLY Org A datasources for multi-org user pinned to Org A", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const res = makeRes();
      await discover({ headers: { authorization: `Bearer ${token}` } }, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(
        res.body.datasources.map((d) => d.id),
        [DS_A],
      );
    });

    it("discover FAILS CLOSED (403) when fraiOS JWT is missing partition (never leaks all orgs)", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
      });
      const res = makeRes();
      await discover({ headers: { authorization: `Bearer ${token}` } }, res);
      assert.equal(res.statusCode, 403);
      assert.match(res.body.error, /Partition claim required/i);
    });

    it("discover returns empty datasources when partition matches zero teams", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-z",
        partition: "org-z",
      });
      const res = makeRes();
      await discover({ headers: { authorization: `Bearer ${token}` } }, res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body.datasources, []);
    });

    it("metaAll FAILS CLOSED (403) when fraiOS JWT is missing partition", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
      });
      const res = makeRes();
      const fakeCubejs = { apiGateway: () => ({}) };
      await metaAll({ headers: { authorization: `Bearer ${token}` } }, res, fakeCubejs);
      assert.equal(res.statusCode, 403);
      assert.match(res.body.error, /Partition claim required/i);
    });

    it("metaAll compiles ONLY Org A datasources for multi-org user pinned to Org A", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const compiledDsIds = [];
      const fakeCubejs = {
        apiGateway: () => ({
          contextByReq: async (_req, secCtx) => ({
            securityContext: secCtx,
            requestId: "req-1",
          }),
          getCompilerApi: async (ctx) => {
            compiledDsIds.push(ctx.securityContext.userScope.dataSource.dataSourceId);
            return {
              metaConfig: async () => [
                {
                  config: {
                    name: "OrgACube",
                    title: "Org A",
                    measures: [],
                    dimensions: [{ name: "id" }],
                    segments: [],
                  },
                },
              ],
            };
          },
          filterVisibleItemsInMeta: (_ctx, cfg) => cfg,
        }),
      };
      const res = makeRes();
      await metaAll(
        { headers: { authorization: `Bearer ${token}` }, get: () => null },
        res,
        fakeCubejs,
      );
      assert.equal(res.statusCode, 200);
      assert.deepEqual(compiledDsIds, [DS_A]);
      assert.deepEqual(
        res.body.datasources.map((d) => d.datasource_id),
        [DS_A],
      );
    });

    it("metaAll returns empty datasources when partition matches zero teams (never compiles Org B)", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-z",
        partition: "org-z",
      });
      let compiled = 0;
      const fakeCubejs = {
        apiGateway: () => ({
          getCompilerApi: async () => {
            compiled++;
            return { metaConfig: async () => [] };
          },
        }),
      };
      const res = makeRes();
      await metaAll({ headers: { authorization: `Bearer ${token}` } }, res, fakeCubejs);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body.datasources, []);
      assert.equal(compiled, 0);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Model-Management routes & profileTable branchId IDOR
  // -------------------------------------------------------------------------
  describe("Model-Management routes & profileTable partition isolation", () => {
    it("validateInBranch ALLOWS multi-org Org A token targeting Org A branch", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const res = makeRes();
      await validateInBranch(
        {
          headers: { authorization: `Bearer ${token}` },
          body: {
            branchId: BR_A,
            mode: "append",
            draft: {
              fileName: "extra_a.yml",
              content: `cubes:\n  - name: ExtraA\n    sql_table: public.extra_a\n    dimensions:\n      - name: id\n        sql: id\n        type: number\n        primary_key: true\n`,
            },
          },
        },
        res,
      );
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.valid, true);
    });

    it("validateInBranch BLOCKS multi-org Org A token targeting Org B branch (403)", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const res = makeRes();
      await validateInBranch(
        {
          headers: { authorization: `Bearer ${token}` },
          body: {
            branchId: BR_B,
            mode: "append",
            draft: { fileName: "new.yml", content: SAMPLE_CUBE_A },
          },
        },
        res,
      );
      assert.equal(res.statusCode, 403);
    });

    it("validateInBranch BLOCKS hard cross-tenant append even on legacy Hasura token (403)", async () => {
      activeUserMembers = [memberA];
      const nativeHasura = await mintHasuraToken(USER_ORG_A_ONLY);
      const res = makeRes();
      await validateInBranch(
        {
          headers: { authorization: `Bearer ${nativeHasura}` },
          body: {
            branchId: BR_B,
            mode: "append",
            draft: { fileName: "new.yml", content: SAMPLE_CUBE_A },
          },
        },
        res,
      );
      assert.equal(res.statusCode, 403);
    });

    it("validateInBranch FAILS CLOSED (403) when fraiOS token lacks partition", async () => {
      const token = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
      });
      const res = makeRes();
      await validateInBranch(
        {
          headers: { authorization: `Bearer ${token}` },
          body: {
            branchId: BR_A,
            mode: "append",
            draft: { fileName: "new.yml", content: SAMPLE_CUBE_A },
          },
        },
        res,
      );
      assert.equal(res.statusCode, 403);
    });

    it("updateDataschema & deleteDataschema BLOCK Org A token targeting Org B file and missing partition", async () => {
      const orgAToken = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const noPartToken = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
      });

      // Multi-org boundary: Org A token -> Org B file
      const resUpdB = makeRes();
      await updateDataschema(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          params: { dataschemaId: FILE_B },
          body: { code: "cubes: []" },
        },
        resUpdB,
      );
      assert.equal(resUpdB.statusCode, 403);

      const resDelB = makeRes();
      await deleteDataschema(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          params: { dataschemaId: FILE_B },
        },
        resDelB,
      );
      assert.equal(resDelB.statusCode, 403);

      // Missing partition -> fails closed 403
      const resNoPart = makeRes();
      await updateDataschema(
        {
          headers: { authorization: `Bearer ${noPartToken}` },
          params: { dataschemaId: FILE_A },
          body: { code: "cubes: []" },
        },
        resNoPart,
      );
      assert.equal(resNoPart.statusCode, 403);

      // Happy path: Org A token -> Org A file
      const resUpdA = makeRes();
      await updateDataschema(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          params: { dataschemaId: FILE_A },
          body: { code: SAMPLE_CUBE_A },
        },
        resUpdA,
      );
      assert.equal(resUpdA.statusCode, 200);
      assert.equal(resUpdA.body.unchanged, true);
    });

    it("versionDiff BLOCKS Org A token targeting Org B versions and missing partition, allows Org A", async () => {
      const orgAToken = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const noPartToken = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
      });

      const resB = makeRes();
      await versionDiff(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          body: { fromVersionId: VER_B1, toVersionId: VER_B2 },
        },
        resB,
      );
      assert.equal(resB.statusCode, 403);

      // Cross-partition pair (one A, one B) must return 403 (not 400 cross-branch oracle)
      const resMixed = makeRes();
      await versionDiff(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          body: { fromVersionId: VER_A1, toVersionId: VER_B1 },
        },
        resMixed,
      );
      assert.equal(resMixed.statusCode, 403);

      const resNoPart = makeRes();
      await versionDiff(
        {
          headers: { authorization: `Bearer ${noPartToken}` },
          body: { fromVersionId: VER_A1, toVersionId: VER_A2 },
        },
        resNoPart,
      );
      assert.equal(resNoPart.statusCode, 403);

      // Happy path: Org A
      const resA = makeRes();
      await versionDiff(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          body: { fromVersionId: VER_A1, toVersionId: VER_A2 },
        },
        resA,
      );
      assert.equal(resA.statusCode, 200);
      assert.equal(resA.body.branchId, BR_A);
    });

    it("versionRollback BLOCKS Org A token targeting Org B version and missing partition, allows Org A", async () => {
      const orgAToken = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const noPartToken = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
      });

      const resB = makeRes();
      await versionRollback(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          body: { branchId: BR_B, toVersionId: VER_B1 },
        },
        resB,
      );
      assert.equal(resB.statusCode, 403);

      // Org A branchId + Org B versionId must fail with 403 before branch mismatch check
      const resCross = makeRes();
      await versionRollback(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          body: { branchId: BR_A, toVersionId: VER_B1 },
        },
        resCross,
      );
      assert.equal(resCross.statusCode, 403);

      const resNoPart = makeRes();
      await versionRollback(
        {
          headers: { authorization: `Bearer ${noPartToken}` },
          body: { branchId: BR_A, toVersionId: VER_A1 },
        },
        resNoPart,
      );
      assert.equal(resNoPart.statusCode, 403);

      // Happy path: Org A
      const resA = makeRes();
      await versionRollback(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          body: { branchId: BR_A, toVersionId: VER_A1 },
        },
        resA,
      );
      assert.equal(resA.statusCode, 200);
      assert.equal(resA.body.newVersionId, "ver-new");
    });

    it("refreshCompiler BLOCKS Org A token targeting Org B branch and missing partition, allows Org A", async () => {
      const orgAToken = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
        partition: "org-a",
      });
      const noPartToken = await signFraiOSHS256({
        userId: "fraios-multi",
        email: "multi@example.com",
        accountId: "acc-org-a",
      });
      const fakeCubejs = { compilerCache: new Map() };

      const resB = makeRes();
      await refreshCompiler(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          body: { branchId: BR_B },
        },
        resB,
        fakeCubejs,
      );
      assert.equal(resB.statusCode, 403);

      const resNoPart = makeRes();
      await refreshCompiler(
        {
          headers: { authorization: `Bearer ${noPartToken}` },
          body: { branchId: BR_A },
        },
        resNoPart,
        fakeCubejs,
      );
      assert.equal(resNoPart.statusCode, 403);

      // Hard cross-tenant (Org A only) -> 404
      activeUserMembers = [memberA];
      const resHard = makeRes();
      await refreshCompiler(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          body: { branchId: BR_B },
        },
        resHard,
        fakeCubejs,
      );
      assert.equal(resHard.statusCode, 404);

      // Happy path: Org A
      activeUserMembers = [memberA, memberB];
      const resA = makeRes();
      await refreshCompiler(
        {
          headers: { authorization: `Bearer ${orgAToken}` },
          body: { branchId: BR_A },
        },
        resA,
        fakeCubejs,
      );
      assert.equal(resA.statusCode, 200);
    });

    it("profileTable BLOCKS cross-partition branchId IDOR before reading dataschemas", async () => {
      const res = makeRes();
      await profileTable(
        {
          headers: {},
          securityContext: {
            userId: USER_MULTI,
            allowedTeamIds: [TEAM_A],
            tokenPayload: { accountId: "acc-org-a", partition: "org-a" },
            userScope: {
              dataSource: {
                dataSourceId: DS_A,
                dbType: "postgres",
                partition: "org-a",
                internalTables: [],
              },
            },
          },
          body: {
            table: "events",
            schema: "public",
            branchId: BR_B, // Org B's branchId passed with Org A datasource!
          },
        },
        res,
        {},
      );
      assert.equal(res.statusCode, 404);
      assert.equal(res.body.code, "branch_not_found");
      assert.equal(findDataSchemasCalls.length, 0, "must never query Org B dataschemas");
    });
  });

  // -------------------------------------------------------------------------
  // 5. ES256 site-bound fraiOS token detection
  // -------------------------------------------------------------------------
  describe("ES256 fraiOS token detection", () => {
    it("classifies ES256 token as fraios even without accountId claim", async () => {
      const { privateKey } = await generateKeyPair("ES256");
      const token = await new SignJWT({ sub: "u1", partition: "org-a" })
        .setProtectedHeader({ alg: "ES256", kid: "k1" })
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      assert.equal(realWorkosAuth.detectTokenType(token), "fraios");
    });
  });

  // -------------------------------------------------------------------------
  // 6. invalidateUserCache (MEDIUM #14)
  // -------------------------------------------------------------------------
  describe("invalidateUserCache", () => {
    it("evicts per-user modelCodeReads and matching workosSubCache entries without disturbing other users, and clears all when omitted", async () => {
      invalidateUserCache();
      fetchGraphQLMock.mock.resetCalls();

      // Seed both users into modelCodeReads and workosSubCache
      setWorkosSubCacheEntry("sub-u1", USER_MULTI, true);
      setWorkosSubCacheEntry("sub-u2", USER_ORG_A_ONLY, true);

      await findUserWithModelCode(USER_MULTI);
      await findUserWithModelCode(USER_ORG_A_ONLY);
      const callsAfterWarmup = fetchGraphQLMock.mock.callCount();

      // Cache hit within 30s TTL: no extra GraphQL query
      await findUserWithModelCode(USER_MULTI);
      assert.equal(fetchGraphQLMock.mock.callCount(), callsAfterWarmup);

      // Targeted invalidation for USER_MULTI evicts only USER_MULTI
      invalidateUserCache(USER_MULTI);
      assert.equal(getWorkosSubCacheEntry("sub-u1"), null);
      assert.equal(getWorkosSubCacheEntry("sub-u2")?.userId, USER_ORG_A_ONLY);

      // USER_ORG_A_ONLY still cached; USER_MULTI refetches
      await findUserWithModelCode(USER_ORG_A_ONLY);
      assert.equal(fetchGraphQLMock.mock.callCount(), callsAfterWarmup);
      await findUserWithModelCode(USER_MULTI);
      assert.equal(fetchGraphQLMock.mock.callCount(), callsAfterWarmup + 1);

      // Global invalidation clears ALL users from both caches
      invalidateUserCache();
      assert.equal(getWorkosSubCacheEntry("sub-u2"), null);
      await findUserWithModelCode(USER_ORG_A_ONLY);
      assert.equal(fetchGraphQLMock.mock.callCount(), callsAfterWarmup + 2);
    });
  });
});
