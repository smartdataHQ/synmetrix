import { describe, it, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import express from "express";
import { SignJWT } from "jose";
import jwt from "jsonwebtoken";
import { parse, Kind } from "graphql";

const TEST_TOKEN_SECRET = "test-fraios-secret-key-at-least-32-chars!!";
const TEST_JWT_KEY = "test-hasura-jwt-secret-key-at-least-32-chars!!";
process.env.TOKEN_SECRET = TEST_TOKEN_SECRET;
process.env.JWT_KEY = TEST_JWT_KEY;
process.env.JWT_ALGORITHM = "HS256";
process.env.JWT_CLAIMS_NAMESPACE = "hasura";
process.env.JWT_EXPIRES_IN = "15";
process.env.INGRESSION_HOST = "";

const TEAM_A = "11111111-1111-4111-8111-111111111111";
const TEAM_B = "22222222-2222-4222-8222-222222222222";
const DS_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DS_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BR_A = "aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BR_B = "bbbb2222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VER_A = "aaaa0001-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VER_B = "bbbb0001-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const FILE_A = "aaaa9999-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FILE_B = "bbbb9999-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const LOG_A = "aaaa3333-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LOG_B = "bbbb3333-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const EVLOG_A = "aaaa3334-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EVLOG_B = "bbbb3334-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CRED_A = "aaaa4444-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CRED_B = "bbbb4444-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AL_A = "aaaa5555-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AL_B = "bbbb5555-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MEM_A = "aaaa6666-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEM_B = "bbbb6666-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MR_A = "aaaa7777-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MR_B = "bbbb7777-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const EXP_A = "aaaa8888-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EXP_B = "bbbb8888-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DASH_A = "aaaa1234-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DASH_B = "bbbb1234-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PIN_A = "aaaa1235-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PIN_B = "bbbb1235-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ALERT_A = "aaaa1236-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ALERT_B = "bbbb1236-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REP_A = "aaaa1237-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REP_B = "bbbb1237-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER_MULTI = "99999999-9999-4999-8999-999999999991";
const USER_ORG_A_ONLY = "99999999-9999-4999-8999-999999999992";
const USER_ORG_B_PEER = "99999999-9999-4999-8999-999999999993";

const RECORD_OWNERS = {
  teams: { [TEAM_A]: [TEAM_A], [TEAM_B]: [TEAM_B] },
  datasources: { [DS_A]: [TEAM_A], [DS_B]: [TEAM_B] },
  branches: { [BR_A]: [TEAM_A], [BR_B]: [TEAM_B] },
  versions: { [VER_A]: [TEAM_A], [VER_B]: [TEAM_B] },
  dataschemas: { [FILE_A]: [TEAM_A], [FILE_B]: [TEAM_B] },
  request_logs: { [LOG_A]: [TEAM_A], [LOG_B]: [TEAM_B] },
  request_event_logs: { [EVLOG_A]: [TEAM_A], [EVLOG_B]: [TEAM_B] },
  sql_credentials: { [CRED_A]: [TEAM_A], [CRED_B]: [TEAM_B] },
  access_lists: { [AL_A]: [TEAM_A], [AL_B]: [TEAM_B] },
  members: { [MEM_A]: [TEAM_A], [MEM_B]: [TEAM_B] },
  member_roles: { [MR_A]: [TEAM_A], [MR_B]: [TEAM_B] },
  explorations: { [EXP_A]: [TEAM_A], [EXP_B]: [TEAM_B] },
  dashboards: { [DASH_A]: [TEAM_A], [DASH_B]: [TEAM_B] },
  pinned_items: { [PIN_A]: [TEAM_A], [PIN_B]: [TEAM_B] },
  alerts: { [ALERT_A]: [TEAM_A], [ALERT_B]: [TEAM_B] },
  reports: { [REP_A]: [TEAM_A], [REP_B]: [TEAM_B] },
  users: {
    [USER_MULTI]: [TEAM_A, TEAM_B],
    [USER_ORG_A_ONLY]: [TEAM_A],
    [USER_ORG_B_PEER]: [TEAM_B],
  },
};

const memberA = {
  id: MEM_A,
  team_id: TEAM_A,
  properties: {},
  team: {
    id: TEAM_A,
    name: "org-a",
    settings: { partition: "org-a" },
    datasources: [
      {
        id: DS_A,
        name: "ds_a",
        db_type: "postgres",
        db_params: {},
        team_id: TEAM_A,
        branches: [{ id: BR_A, name: "main", status: "active", versions: [] }],
      },
    ],
  },
  member_roles: [{ id: MR_A, team_role: "owner", access_list: null }],
};

const memberB = {
  id: MEM_B,
  team_id: TEAM_B,
  properties: {},
  team: {
    id: TEAM_B,
    name: "org-b",
    settings: { partition: "org-b" },
    datasources: [
      {
        id: DS_B,
        name: "ds_b",
        db_type: "postgres",
        db_params: {},
        team_id: TEAM_B,
        branches: [{ id: BR_B, name: "main", status: "active", versions: [] }],
      },
    ],
  },
  member_roles: [{ id: MR_B, team_role: "owner", access_list: null }],
};

let activeUserMembers = [memberA, memberB];

const defaultFetchGraphQLImpl = async (query, variables = {}) => {
  if (query.includes("members(where: {user_id:")) {
    return { data: { members: activeUserMembers } };
  }
  if (query.includes("FindAccountByEmail")) {
    const email = variables.email || "";
    const uid = email.includes("single") ? USER_ORG_A_ONLY : USER_MULTI;
    return { data: { accounts: [{ id: "acc-1", user_id: uid, email }] } };
  }
  if (query.includes("FindTeamByName")) {
    return {
      data: { teams: [{ id: variables.name === "org-b" ? TEAM_B : TEAM_A }] },
    };
  }
  if (query.includes("CreateMember")) {
    return { data: { insert_members_one: null } };
  }
  if (query.includes("FindMember")) {
    return {
      data: { members: [{ id: MEM_A, member_roles: [{ team_role: "owner" }] }] },
    };
  }
  return { data: {} };
};

const fetchGraphQLMock = mock.fn(defaultFetchGraphQLImpl);

mock.module("../../utils/graphql.js", {
  namedExports: { fetchGraphQL: fetchGraphQLMock },
});

const { default: createHasuraProxy } = await import("../hasuraProxy.js");
const { mintHasuraToken, hasuraTokenForUser } = await import(
  "../../utils/mintHasuraToken.js"
);
const { invalidateWorkosSubCache } = await import(
  "../../utils/dataSourceHelpers.js"
);
const { mintedTokenCache } = await import("../../utils/mintedTokenCache.js");
const {
  OWNERSHIP_QUERIES,
  defaultLookupRecordOwnership,
  enforceGraphQLPartition,
  GraphQLPartitionError,
} = await import("../../utils/graphqlPartitionGuard.js");

async function signFraiOS(claims) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(TEST_TOKEN_SECRET));
}

describe("Hasura proxy (/v1/graphql) active-account partition isolation", () => {
  let proxyServer;
  let proxyUrl;
  let mockHasuraServer;
  let mockHasuraUrl;
  let forwardedRequests = [];
  let forwardedWsUpgrades = [];
  let lookupOwnership;

  before(async () => {
    // Upstream mock Hasura server (records every HTTP and WS request that gets past the proxy)
    const hasuraApp = express();
    hasuraApp.use(express.json());
    hasuraApp.all("/v1/graphql", (req, res) => {
      forwardedRequests.push({
        method: req.method,
        headers: { ...req.headers },
        body: req.body,
      });
      res.status(200).json({ data: { ok: true } });
    });
    await new Promise((resolve) => {
      mockHasuraServer = hasuraApp.listen(0, "127.0.0.1", () => {
        mockHasuraUrl = `http://127.0.0.1:${mockHasuraServer.address().port}`;
        resolve();
      });
    });
    mockHasuraServer.on("upgrade", (req, socket) => {
      forwardedWsUpgrades.push({
        url: req.url,
        headers: { ...req.headers },
      });
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "\r\n",
      );
      socket.end();
    });

    lookupOwnership = async (tableName, id) => {
      const tableMap = RECORD_OWNERS[tableName] || {};
      if (!Object.prototype.hasOwnProperty.call(tableMap, id)) {
        return { exists: false, teamIds: [] };
      }
      return {
        exists: true,
        teamIds: tableMap[id],
        ...(tableName === "users" ? { userId: id } : {}),
      };
    };

    const proxyApp = express();
    // Mounted BEFORE express.json() — matches index.js production ordering!
    const hasuraProxy = createHasuraProxy({
      hasuraEndpoint: `${mockHasuraUrl}/v1/graphql`,
      lookupOwnership,
    });
    proxyApp.use(hasuraProxy);

    await new Promise((resolve) => {
      proxyServer = proxyApp.listen(0, "127.0.0.1", () => {
        proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;
        resolve();
      });
    });
    // Wire guarded WebSocket upgrade handler exactly like index.js
    proxyServer.on("upgrade", (req, socket, head) => {
      hasuraProxy.handleUpgrade(req, socket, head);
    });
  });

  after(async () => {
    await new Promise((resolve) => proxyServer.close(resolve));
    await new Promise((resolve) => mockHasuraServer.close(resolve));
  });

  beforeEach(() => {
    fetchGraphQLMock.mock.mockImplementation(defaultFetchGraphQLImpl);
    activeUserMembers = [memberA, memberB];
    forwardedRequests = [];
    forwardedWsUpgrades = [];
    invalidateWorkosSubCache(null);
    mintedTokenCache.invalidateAll();
  });

  async function gqlPost(body, token, extraHeaders = {}) {
    const res = await fetch(`${proxyUrl}/v1/graphql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text ? JSON.parse(text) : null,
    };
  }

  // -------------------------------------------------------------------------
  // Happy paths (Org A) + minted JWT claims + header stripping
  // -------------------------------------------------------------------------
  it("allows Org A operations, injects partition where predicate, strips x-hasura-* headers, and pins minted JWT", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const res = await gqlPost(
      {
        query: `query ListBranches($datasourceId: uuid!) {
          branches(where: { datasource_id: { _eq: $datasourceId } }) { id name }
        }`,
        variables: { datasourceId: DS_A },
      },
      token,
      { "x-hasura-admin-secret": "spoofed", "x-hasura-role": "admin" },
    );
    assert.equal(res.status, 200);
    assert.equal(forwardedRequests.length, 1);

    const fwd = forwardedRequests[0];
    // Security boundary: client x-hasura-* headers stripped
    assert.equal(fwd.headers["x-hasura-admin-secret"], undefined);
    assert.equal(fwd.headers["x-hasura-role"], undefined);

    // Minted Hasura JWT carries x-hasura-user-id AND x-hasura-partition
    const mintedBearer = fwd.headers.authorization.replace(/^Bearer /, "");
    const decoded = jwt.verify(mintedBearer, TEST_JWT_KEY, {
      algorithms: ["HS256"],
    });
    assert.equal(decoded.hasura["x-hasura-user-id"], USER_MULTI);
    assert.equal(decoded.hasura["x-hasura-partition"], "org-a");

    // Forwarded query has valid GraphQL AST with mandatory _and partition predicate
    const ast = parse(fwd.body.query);
    assert.ok(ast.definitions.length === 1);
    assert.match(fwd.body.query, /_and:/);
    assert.match(fwd.body.query, new RegExp(TEAM_A));
    assert.doesNotMatch(fwd.body.query, new RegExp(TEAM_B));
  });

  it("wraps shared nullable $where variable ONCE across list + aggregate queries (AllLogs pattern)", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const res = await gqlPost(
      {
        query: `query AllLogs($where: request_logs_bool_exp) {
          request_logs(where: $where) { id request_event_logs_aggregate { aggregate { count } } }
          request_logs_aggregate(where: $where) { aggregate { count } }
        }`,
        variables: { where: { duration: { _gte: 100 } } },
      },
      token,
    );
    assert.equal(res.status, 200);
    assert.equal(forwardedRequests.length, 1);

    const fwd = forwardedRequests[0];
    // AST keeps `where: $where` so GraphQL variable nullability stays 100% valid
    assert.match(fwd.body.query, /request_logs\(where: \$where\)/);
    assert.match(fwd.body.query, /request_logs_aggregate\(where: \$where\)/);
    // Nested request_event_logs_aggregate also received partition predicate
    assert.match(
      fwd.body.query,
      new RegExp(
        `request_event_logs_aggregate\\(\\s*where: \\{request_log: \\{datasource: \\{team_id: \\{_in: \\["${TEAM_A}"\\]\\}\\}\\}\\}\\s*\\)`,
      ),
    );
    // Runtime $where variable was wrapped ONCE with _and
    assert.deepEqual(fwd.body.variables.where, {
      _and: [
        { datasource: { team_id: { _in: [TEAM_A] } } },
        { duration: { _gte: 100 } },
      ],
    });
  });

  it("allows all legitimate Org A *_by_pk queries, mutations, nested inserts, and Actions", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const allowedOps = [
      { query: `query ($id: uuid!) { datasources_by_pk(id: $id) { id name } }`, variables: { id: DS_A } },
      { query: `query ($id: uuid!) { branches_by_pk(id: $id) { id } }`, variables: { id: BR_A } },
      { query: `query ($id: uuid!) { dataschemas_by_pk(id: $id) { id code } }`, variables: { id: FILE_A } },
      { query: `query ($id: uuid!) { request_logs_by_pk(id: $id) { id } }`, variables: { id: LOG_A } },
      { query: `query ($id: uuid!) { sql_credentials_by_pk(id: $id) { id } }`, variables: { id: CRED_A } },
      { query: `query ($id: uuid!) { access_lists_by_pk(id: $id) { id } }`, variables: { id: AL_A } },
      { query: `query ($id: uuid!) { members_by_pk(id: $id) { id } }`, variables: { id: MEM_A } },
      { query: `query ($id: uuid!) { member_roles_by_pk(id: $id) { id } }`, variables: { id: MR_A } },
      {
        query: `mutation ($object: branches_insert_input!) { insert_branches_one(object: $object) { id } }`,
        variables: { object: { datasource_id: DS_A, name: "feature-a", status: "created" } },
      },
      {
        query: `mutation ($object: versions_insert_input!) { insert_versions_one(object: $object) { id } }`,
        variables: {
          object: {
            branch_id: BR_A,
            checksum: "abc",
            dataschemas: { data: [{ name: "a.yml", code: "cubes: []", datasource_id: DS_A }] },
          },
        },
      },
      {
        query: `mutation ($id: uuid!) { update_branches_by_pk(pk_columns: { id: $id }, _set: { name: "renamed" }) { id } }`,
        variables: { id: BR_A },
      },
      {
        query: `mutation ($id: uuid!) { update_member_roles_by_pk(pk_columns: { id: $id }, _set: { access_list_id: null }) { id } }`,
        variables: { id: MR_A },
      },
      {
        query: `mutation ($id: uuid!) { delete_branches_by_pk(id: $id) { id } }`,
        variables: { id: BR_A },
      },
      {
        query: `mutation ($id: uuid!) { check_connection(datasource_id: $id) { code message } }`,
        variables: { id: DS_A },
      },
      {
        query: `mutation ($id: uuid!) { update_team_properties(team_id: $id, properties: {}) { success } }`,
        variables: { id: TEAM_A },
      },
      {
        query: `mutation ($id: uuid!) { update_member_properties(member_id: $id, properties: {}) { success } }`,
        variables: { id: MEM_A },
      },
    ];

    for (const op of allowedOps) {
      const res = await gqlPost(op, token);
      assert.equal(res.status, 200, `Expected 200 for ${op.query}, got ${res.status}: ${JSON.stringify(res.body)}`);
    }
    assert.equal(forwardedRequests.length, allowedOps.length);
  });

  // -------------------------------------------------------------------------
  // Multi-Account Active-Account Boundary: Org A+B user pinned to Org A -> Org B
  // -------------------------------------------------------------------------
  it("BLOCKS EVERY *_by_pk query targeting Org B (multi-org boundary) BEFORE reaching Hasura", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const orgBTargets = [
      ["teams_by_pk", TEAM_B],
      ["datasources_by_pk", DS_B],
      ["branches_by_pk", BR_B],
      ["versions_by_pk", VER_B],
      ["dataschemas_by_pk", FILE_B],
      ["request_logs_by_pk", LOG_B],
      ["request_event_logs_by_pk", EVLOG_B],
      ["sql_credentials_by_pk", CRED_B],
      ["access_lists_by_pk", AL_B],
      ["members_by_pk", MEM_B],
      ["member_roles_by_pk", MR_B],
      ["explorations_by_pk", EXP_B],
      ["dashboards_by_pk", DASH_B],
      ["pinned_items_by_pk", PIN_B],
      ["alerts_by_pk", ALERT_B],
      ["reports_by_pk", REP_B],
      ["users_by_pk", USER_ORG_B_PEER],
    ];

    for (const [field, id] of orgBTargets) {
      const res = await gqlPost(
        { query: `query ($id: uuid!) { ${field}(id: $id) { id } }`, variables: { id } },
        token,
      );
      assert.equal(res.status, 403, `Expected 403 for ${field}(${id})`);
    }
    assert.equal(forwardedRequests.length, 0, "Zero cross-partition requests may reach Hasura");
  });

  it("BLOCKS hard cross-tenant user (Org A only) targeting Org B objects with identical 403 (no existence oracle)", async () => {
    activeUserMembers = [memberA];
    const token = await signFraiOS({
      userId: "fraios-single",
      email: "single@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const orgBRes = await gqlPost(
      { query: `query ($id: uuid!) { dataschemas_by_pk(id: $id) { id code } }`, variables: { id: FILE_B } },
      token,
    );
    const fakeIdRes = await gqlPost(
      { query: `query ($id: uuid!) { dataschemas_by_pk(id: $id) { id code } }`, variables: { id: "00000000-0000-4000-8000-000000000000" } },
      token,
    );
    assert.equal(orgBRes.status, 403);
    assert.equal(fakeIdRes.status, 403);
    assert.equal(orgBRes.body.error, fakeIdRes.body.error);
    assert.equal(forwardedRequests.length, 0);
  });

  // -------------------------------------------------------------------------
  // GraphQL Evasion & Side-Channel Defenses
  // -------------------------------------------------------------------------
  it("BLOCKS alias, inline literal, variable default, named fragment, inline fragment, and multi-op evasions", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const evasions = [
      // Alias evasion
      { query: `query ($id: uuid!) { harmless: dataschemas_by_pk(id: $id) { code } }`, variables: { id: FILE_B } },
      // Inline literal evasion
      { query: `query { datasources_by_pk(id: "${DS_B}") { name } }` },
      // Variable default-value evasion
      { query: `query ($id: uuid = "${BR_B}") { branches_by_pk(id: $id) { name } }` },
      // Named fragment root evasion
      { query: `query { ...Steal } fragment Steal on query_root { request_logs_by_pk(id: "${LOG_B}") { id } }` },
      // Inline fragment root evasion
      { query: `query { ... on query_root { sql_credentials_by_pk(id: "${CRED_B}") { username } } }` },
      // Multi-operation smuggling selecting Evil
      {
        operationName: "Evil",
        query: `query Good { teams { id } } query Evil { access_lists_by_pk(id: "${AL_B}") { config } }`,
      },
      // Batch array with 1 valid + 1 cross-partition op
      [
        { query: `query { teams { id } }` },
        { query: `query { datasources_by_pk(id: "${DS_B}") { id } }` },
      ],
    ];

    for (const payload of evasions) {
      const res = await gqlPost(payload, token);
      assert.equal(res.status, 403, `Expected 403 for evasion ${JSON.stringify(payload)}`);
    }
    assert.equal(forwardedRequests.length, 0);

    // Multi-op selecting Good must strip Evil from forwarded document
    const goodRes = await gqlPost(
      {
        operationName: "Good",
        query: `query Good { teams { id } } query Evil { datasources_by_pk(id: "${DS_B}") { id } }`,
      },
      token,
    );
    assert.equal(goodRes.status, 200);
    assert.doesNotMatch(forwardedRequests[0].body.query, /Evil/);
    assert.doesNotMatch(forwardedRequests[0].body.query, new RegExp(DS_B));
  });

  it("recursively scopes nested user/member traversals so Org B objects cannot be reached via users", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const res = await gqlPost(
      {
        query: `query Traverse {
          teams {
            id
            members {
              user {
                id
                datasources { id name }
                teams { id name }
                branches { id }
                sql_credentials { id username }
              }
            }
          }
        }`,
      },
      token,
    );
    assert.equal(res.status, 200);
    const forwardedQuery = forwardedRequests[0].body.query;
    const ast = parse(forwardedQuery);
    const fieldsWithWhere = new Map();
    const walk = (selSet) => {
      for (const s of selSet?.selections || []) {
        if (s.kind === Kind.FIELD) {
          const hasWhere = (s.arguments || []).some((a) => a.name.value === "where");
          if (s.selectionSet) {
            fieldsWithWhere.set(s.name.value, hasWhere);
            walk(s.selectionSet);
          }
        }
      }
    };
    walk(ast.definitions[0].selectionSet);
    assert.equal(fieldsWithWhere.get("teams"), true);
    assert.equal(fieldsWithWhere.get("members"), true);
    assert.equal(fieldsWithWhere.get("datasources"), true);
    assert.equal(fieldsWithWhere.get("branches"), true);
    assert.equal(fieldsWithWhere.get("sql_credentials"), true);
  });

  it("BLOCKS _exists, aggregate where filters, and aggregate order_by blind oracles, and scopes nested where filters", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    // Inline _exists blind oracle -> 403
    const resExistsInline = await gqlPost(
      {
        query: `query {
          teams(where: { _exists: { _table: { name: "dataschemas" }, _where: { code: { _ilike: "%secret%" } } } }) { id }
        }`,
      },
      token,
    );
    assert.equal(resExistsInline.status, 403);

    // Variable _exists blind oracle -> 403
    const resExistsVar = await gqlPost(
      {
        query: `query ($w: teams_bool_exp) { teams(where: $w) { id } }`,
        variables: {
          w: { _exists: { _table: { name: "dataschemas" }, _where: {} } },
        },
      },
      token,
    );
    assert.equal(resExistsVar.status, 403);

    // Aggregate filter inside where -> 403
    const resAggWhere = await gqlPost(
      {
        query: `query { users(where: { datasources_aggregate: { count: { predicate: { _gt: 1 } } } }) { id } }`,
      },
      token,
    );
    assert.equal(resAggWhere.status, 403);

    // Aggregate order_by side-channel -> 403
    const resAggOrder = await gqlPost(
      {
        query: `query { users(order_by: { datasources_aggregate: { count: desc } }) { id } }`,
      },
      token,
    );
    assert.equal(resAggOrder.status, 403);
    assert.equal(forwardedRequests.length, 0);

    // Nested relation filter inside where (`teams -> members -> user -> datasources`) gets partition-conjoined!
    const resNestedWhere = await gqlPost(
      {
        query: `query {
          teams(where: { members: { user: { datasources: { id: { _eq: "${DS_B}" } } } } }) { id }
        }`,
      },
      token,
    );
    assert.equal(resNestedWhere.status, 200);
    const q = forwardedRequests[0].body.query;
    // Nested `datasources` inside where MUST be conjoined with team_id: _in: [TEAM_A]
    assert.match(q, /datasources: \{_and: \[\{team_id: \{_in: \["11111111-1111-4111-8111-111111111111"\]\}\}/);
  });

  // -------------------------------------------------------------------------
  // Cross-Partition Mutations & Actions
  // -------------------------------------------------------------------------
  it("BLOCKS cross-partition inserts, nested mixed inserts, upsert-by-ID hijacks, updates, re-parenting, deletes, and Actions", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const blockedMutations = [
      // Insert branch on Org B datasource
      {
        query: `mutation ($ds: uuid!) { insert_branches_one(object: { datasource_id: $ds, name: "evil" }) { id } }`,
        variables: { ds: DS_B },
      },
      // Insert version on Org A branch with nested dataschema pointing to Org B datasource!
      {
        query: `mutation ($obj: versions_insert_input!) { insert_versions_one(object: $obj) { id } }`,
        variables: {
          obj: {
            branch_id: BR_A,
            checksum: "x",
            dataschemas: { data: [{ name: "a.yml", code: "x", datasource_id: DS_B }] },
          },
        },
      },
      // Upsert-by-ID hijacking Org B datasource into Org A!
      {
        query: `mutation ($obj: datasources_insert_input!) {
          insert_datasources_one(object: $obj, on_conflict: { constraint: datasources_pkey, update_columns: [name] }) { id }
        }`,
        variables: { obj: { id: DS_B, team_id: TEAM_A, name: "hijacked", db_type: "postgres", db_params: {} } },
      },
      // Insert access_list on Org B team
      {
        query: `mutation ($t: uuid!) { insert_access_lists_one(object: { team_id: $t, name: "evil", config: {} }) { id } }`,
        variables: { t: TEAM_B },
      },
      // Insert sql_credential on Org B datasource
      {
        query: `mutation ($ds: uuid!) { insert_sql_credentials_one(object: { datasource_id: $ds, username: "u", password: "p" }) { id } }`,
        variables: { ds: DS_B },
      },
      // Update Org B branch by pk
      {
        query: `mutation ($id: uuid!) { update_branches_by_pk(pk_columns: { id: $id }, _set: { name: "pwned" }) { id } }`,
        variables: { id: BR_B },
      },
      // Re-parent Org A access_list into Org B team via _set.team_id
      {
        query: `mutation ($id: uuid!, $t: uuid!) { update_access_lists_by_pk(pk_columns: { id: $id }, _set: { team_id: $t }) { id } }`,
        variables: { id: AL_A, t: TEAM_B },
      },
      // Assign Org B access_list onto Org A member_role
      {
        query: `mutation ($id: uuid!, $al: uuid!) { update_member_roles_by_pk(pk_columns: { id: $id }, _set: { access_list_id: $al }) { id } }`,
        variables: { id: MR_A, al: AL_B },
      },
      // Delete Org B branch / datasource / credential / access_list / member
      { query: `mutation ($id: uuid!) { delete_branches_by_pk(id: $id) { id } }`, variables: { id: BR_B } },
      { query: `mutation ($id: uuid!) { delete_datasources_by_pk(id: $id) { id } }`, variables: { id: DS_B } },
      { query: `mutation ($id: uuid!) { delete_sql_credentials_by_pk(id: $id) { id } }`, variables: { id: CRED_B } },
      { query: `mutation ($id: uuid!) { delete_access_lists_by_pk(id: $id) { id } }`, variables: { id: AL_B } },
      { query: `mutation ($id: uuid!) { delete_members_by_pk(id: $id) { id } }`, variables: { id: MEM_B } },
      // Cross-partition Actions
      { query: `mutation ($id: uuid!) { check_connection(datasource_id: $id) { code } }`, variables: { id: DS_B } },
      { query: `mutation ($id: String!) { export_data_models(branch_id: $id) { download_url } }`, variables: { id: BR_B } },
      { query: `mutation ($t: uuid!) { invite_team_member(email: "x@y.com", teamId: $t) { memberId } }`, variables: { t: TEAM_B } },
      { query: `mutation ($t: uuid!) { update_team_properties(team_id: $t, properties: {}) { success } }`, variables: { t: TEAM_B } },
      { query: `mutation ($m: uuid!) { update_member_properties(member_id: $m, properties: {}) { success } }`, variables: { m: MEM_B } },
      { query: `mutation ($ds: uuid!, $t: uuid!) { copy_datasource(datasource_id: $ds, target_team_id: $t) { id } }`, variables: { ds: DS_A, t: TEAM_B } },
      { query: `mutation { list_all_teams { total } }` },
      { query: `mutation { create_team(name: "rogue") { id } }` },
      // Unknown / restricted root tables (fail closed)
      { query: `query { audit_logs { id } }` },
      { query: `query { reconciliation_runs { id } }` },
    ];

    for (const op of blockedMutations) {
      const res = await gqlPost(op, token);
      assert.equal(res.status, 403, `Expected 403 for ${op.query}, got ${res.status}`);
    }
    assert.equal(forwardedRequests.length, 0);
  });

  // -------------------------------------------------------------------------
  // Fail-Closed Edge Cases & Legacy Compatibility
  // -------------------------------------------------------------------------
  it("FAILS CLOSED on missing partition, unmatched partition, GET bypass, and replayed partition-pinned Hasura token", async () => {
    const noPartToken = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
    });
    assert.equal((await gqlPost({ query: `{ teams { id } }` }, noPartToken)).status, 403);

    const unmatchedToken = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-z",
      partition: "org-z",
    });
    assert.equal((await gqlPost({ query: `{ teams { id } }` }, unmatchedToken)).status, 403);

    // GET bypass blocked with 405
    const orgAToken = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });
    const getRes = await fetch(
      `${proxyUrl}/v1/graphql?query=${encodeURIComponent("{ teams { id } }")}`,
      { headers: { Authorization: `Bearer ${orgAToken}` } },
    );
    assert.equal(getRes.status, 405);

    // Replaying proxy-minted partition-pinned Hasura JWT targeting Org B -> 403!
    const pinnedHasura = await mintHasuraToken(USER_MULTI, { partition: "org-a" });
    const replayRes = await gqlPost(
      { query: `query ($id: uuid!) { datasources_by_pk(id: $id) { id } }`, variables: { id: DS_B } },
      pinnedHasura,
    );
    assert.equal(replayRes.status, 403);
    assert.equal(forwardedRequests.length, 0);
  });

  it("scopes bulk update/delete/update_many/on_conflict mutations and rejects cross-partition _set in bulk updates", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    // Bulk update_branches -> injects partition predicate into where
    const resBulkUpd = await gqlPost(
      {
        query: `mutation { update_branches(where: { status: { _eq: created } }, _set: { name: "x" }) { affected_rows } }`,
      },
      token,
    );
    assert.equal(resBulkUpd.status, 200);
    assert.match(
      forwardedRequests[0].body.query,
      new RegExp(`team_id: \\{_in: \\["${TEAM_A}"\\]\\}`),
    );

    // Bulk delete_branches -> injects partition predicate into where
    const resBulkDel = await gqlPost(
      {
        query: `mutation { delete_branches(where: { id: { _eq: "${BR_B}" } }) { affected_rows } }`,
      },
      token,
    );
    assert.equal(resBulkDel.status, 200);
    assert.match(
      forwardedRequests[1].body.query,
      new RegExp(`_and: \\[\\{datasource: \\{team_id: \\{_in: \\["${TEAM_A}"\\]\\}\\}\\}`),
    );

    // update_branches_many via variable -> wraps every item's where
    const resMany = await gqlPost(
      {
        query: `mutation ($updates: [branches_updates!]!) { update_branches_many(updates: $updates) { affected_rows } }`,
        variables: {
          updates: [
            { where: { name: { _eq: "dev" } }, _set: { name: "dev2" } },
          ],
        },
      },
      token,
    );
    assert.equal(resMany.status, 200);
    assert.deepEqual(forwardedRequests[2].body.variables.updates[0].where, {
      _and: [
        { datasource: { team_id: { _in: [TEAM_A] } } },
        { name: { _eq: "dev" } },
      ],
    });

    // update_access_lists_many trying to re-parent team_id to Org B -> 403!
    const resManyEvil = await gqlPost(
      {
        query: `mutation ($updates: [access_lists_updates!]!) { update_access_lists_many(updates: $updates) { affected_rows } }`,
        variables: {
          updates: [{ where: {}, _set: { team_id: TEAM_B } }],
        },
      },
      token,
    );
    assert.equal(resManyEvil.status, 403);

    // insert_dataschemas_one with on_conflict -> injects partition predicate into on_conflict.where
    const resUpsert = await gqlPost(
      {
        query: `mutation ($obj: dataschemas_insert_input!) {
          insert_dataschemas_one(
            object: $obj,
            on_conflict: { constraint: dataschemas_datasource_id_name_key, update_columns: [code] }
          ) { id }
        }`,
        variables: {
          obj: { name: "orders.yml", code: "cubes: []", datasource_id: DS_A },
        },
      },
      token,
    );
    assert.equal(resUpsert.status, 200);
    assert.match(
      forwardedRequests[3].body.query,
      new RegExp(`on_conflict: \\{constraint: dataschemas_datasource_id_name_key, update_columns: \\[code\\], where: \\{datasource: \\{team_id: \\{_in: \\["${TEAM_A}"\\]\\}\\}\\}\\}`),
    );
  });

  it("allows legacy unscoped native Hasura HS256 UI tokens to pass through unchanged", async () => {
    activeUserMembers = [memberA];
    const nativeHasura = await mintHasuraToken(USER_ORG_A_ONLY);
    const res = await gqlPost({ query: `query { teams { id name } }` }, nativeHasura);
    assert.equal(res.status, 200);
    assert.equal(forwardedRequests.length, 1);
    assert.equal(forwardedRequests[0].body.query, "query { teams { id name } }");
  });

  // -------------------------------------------------------------------------
  // Red-Team Finding #1: Prevent update_teams* rename & settings.partition hijack
  // -------------------------------------------------------------------------
  it("BLOCKS update_teams* touching name or settings (AST inline, variables, defaults, all jsonb ops) and partition keys in team Actions", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const blockedTeamMutations = [
      // update_teams_by_pk inline _set.name / _set.settings
      { query: `mutation { update_teams_by_pk(pk_columns: { id: "${TEAM_A}" }, _set: { name: "org-b" }) { id } }` },
      { query: `mutation { update_teams_by_pk(pk_columns: { id: "${TEAM_A}" }, _set: { settings: { partition: "org-b" } }) { id } }` },
      // update_teams_by_pk via variable and variable default
      {
        query: `mutation ($id: uuid!, $s: teams_set_input!) { update_teams_by_pk(pk_columns: { id: $id }, _set: $s) { id } }`,
        variables: { id: TEAM_A, s: { name: "org-b" } },
      },
      {
        query: `mutation ($id: uuid!, $s: teams_set_input = { settings: { partition: "org-b" } }) { update_teams_by_pk(pk_columns: { id: $id }, _set: $s) { id } }`,
        variables: { id: TEAM_A },
      },
      // update_teams_by_pk JSONB operators (_append, _prepend, _delete_key, _delete_elem, _delete_at_path)
      { query: `mutation { update_teams_by_pk(pk_columns: { id: "${TEAM_A}" }, _append: { settings: { partition: "org-b" } }) { id } }` },
      { query: `mutation { update_teams_by_pk(pk_columns: { id: "${TEAM_A}" }, _prepend: { settings: { partition: "org-b" } }) { id } }` },
      { query: `mutation { update_teams_by_pk(pk_columns: { id: "${TEAM_A}" }, _delete_key: { settings: "partition" }) { id } }` },
      { query: `mutation { update_teams_by_pk(pk_columns: { id: "${TEAM_A}" }, _delete_elem: { settings: 0 }) { id } }` },
      { query: `mutation { update_teams_by_pk(pk_columns: { id: "${TEAM_A}" }, _delete_at_path: { settings: ["partition"] }) { id } }` },
      // bulk update_teams
      { query: `mutation { update_teams(where: {}, _set: { name: "org-b" }) { affected_rows } }` },
      { query: `mutation ($a: teams_append_input!) { update_teams(where: {}, _append: $a) { affected_rows } }`, variables: { a: { settings: { partition: "org-b" } } } },
      // update_teams_many inline list and variable
      { query: `mutation { update_teams_many(updates: [{ where: {}, _set: { name: "org-b" } }]) { affected_rows } }` },
      {
        query: `mutation ($u: [teams_updates!]!) { update_teams_many(updates: $u) { affected_rows } }`,
        variables: { u: [{ where: {}, _delete_key: { settings: "partition" } }] },
      },
      // update_team_settings Action with partition key (case-insensitive, inline, variable, nested)
      { query: `mutation { update_team_settings(team_id: "${TEAM_A}", settings: { partition: "org-b" }) { code } }` },
      {
        query: `mutation ($t: uuid!, $s: jsonb!) { update_team_settings(team_id: $t, settings: $s) { code } }`,
        variables: { t: TEAM_A, s: { PARTITION: "org-b" } },
      },
      {
        query: `mutation ($t: uuid!, $s: jsonb!) { update_team_settings(team_id: $t, settings: $s) { code } }`,
        variables: { t: TEAM_A, s: { " Partition ": null } },
      },
      {
        query: `mutation ($t: uuid!, $s: jsonb!) { update_team_settings(team_id: $t, settings: $s) { code } }`,
        variables: { t: TEAM_A, s: { nested: { partition: "org-b" } } },
      },
      // update_team_properties Action with partition key (case-insensitive, inline, variable, nested)
      { query: `mutation { update_team_properties(team_id: "${TEAM_A}", properties: { partition: "org-b" }) { success } }` },
      {
        query: `mutation ($t: uuid!, $p: jsonb!) { update_team_properties(team_id: $t, properties: $p) { success } }`,
        variables: { t: TEAM_A, p: { Partition: null } },
      },
      {
        query: `mutation ($t: uuid!, $p: jsonb!) { update_team_properties(team_id: $t, properties: $p) { success } }`,
        variables: { t: TEAM_A, p: { deep: [{ PARTITION: "org-b" }] } },
      },
    ];

    for (const op of blockedTeamMutations) {
      const res = await gqlPost(op, token);
      assert.equal(res.status, 403, `Expected 403 for ${op.query}, got ${res.status}`);
    }
    assert.equal(forwardedRequests.length, 0);

    // Non-partition update_team_settings on own Org A team still succeeds
    const okRes = await gqlPost(
      {
        query: `mutation ($t: uuid!, $s: jsonb!) { update_team_settings(team_id: $t, settings: $s) { code } }`,
        variables: { t: TEAM_A, s: { default_models: { opt_out: ["semantic_events"] } } },
      },
      token,
    );
    assert.equal(okRes.status, 200);
    assert.equal(forwardedRequests.length, 1);
  });

  // -------------------------------------------------------------------------
  // Red-Team Finding #2: Close nested insert on_conflict bypass
  // -------------------------------------------------------------------------
  it("BLOCKS nested array-relation and object-relation on_conflict in inserts (inline AST, variables, defaults, deep nesting)", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const nestedOnConflictOps = [
      // Inline AST array-relation nested on_conflict (upsert without partition where)
      {
        query: `mutation {
          insert_versions_one(object: {
            branch_id: "${BR_A}",
            checksum: "x",
            dataschemas: {
              data: [{ name: "a.yml", code: "x", datasource_id: "${DS_A}" }],
              on_conflict: { constraint: dataschemas_datasource_id_name_key, update_columns: [code] }
            }
          }) { id }
        }`,
      },
      // Inline AST nested on_conflict carrying _exists blind oracle
      {
        query: `mutation {
          insert_versions_one(object: {
            branch_id: "${BR_A}",
            checksum: "x",
            dataschemas: {
              data: [{ name: "a.yml", code: "x", datasource_id: "${DS_A}" }],
              on_conflict: {
                constraint: dataschemas_pkey,
                update_columns: [code],
                where: { _exists: { _table: { name: "dataschemas" }, _where: {} } }
              }
            }
          }) { id }
        }`,
      },
      // Variable $obj containing nested on_conflict
      {
        query: `mutation ($obj: versions_insert_input!) { insert_versions_one(object: $obj) { id } }`,
        variables: {
          obj: {
            branch_id: BR_A,
            checksum: "x",
            dataschemas: {
              data: [{ name: "a.yml", code: "x", datasource_id: DS_A }],
              on_conflict: { constraint: "dataschemas_pkey", update_columns: ["code"] },
            },
          },
        },
      },
      // Nested variable $oc inside inline object
      {
        query: `mutation ($oc: dataschemas_on_conflict) {
          insert_versions_one(object: {
            branch_id: "${BR_A}",
            checksum: "x",
            dataschemas: {
              data: [{ name: "a.yml", code: "x", datasource_id: "${DS_A}" }],
              on_conflict: $oc
            }
          }) { id }
        }`,
        variables: { oc: { constraint: "dataschemas_pkey", update_columns: ["code"] } },
      },
      // Variable default $oc
      {
        query: `mutation ($oc: dataschemas_on_conflict = { constraint: dataschemas_pkey, update_columns: [code] }) {
          insert_versions_one(object: {
            branch_id: "${BR_A}",
            checksum: "x",
            dataschemas: {
              data: [{ name: "a.yml", code: "x", datasource_id: "${DS_A}" }],
              on_conflict: $oc
            }
          }) { id }
        }`,
      },
      // Bulk insert_versions where 2nd object carries nested on_conflict
      {
        query: `mutation ($objects: [versions_insert_input!]!) { insert_versions(objects: $objects) { affected_rows } }`,
        variables: {
          objects: [
            { branch_id: BR_A, checksum: "ok" },
            {
              branch_id: BR_A,
              checksum: "evil",
              dataschemas: {
                data: [{ name: "a.yml", code: "x", datasource_id: DS_A }],
                on_conflict: { constraint: "dataschemas_pkey", update_columns: ["code"] },
              },
            },
          ],
        },
      },
      // 3-level deep nested insert (datasources -> branches -> versions -> dataschemas -> on_conflict)
      {
        query: `mutation ($obj: datasources_insert_input!) { insert_datasources_one(object: $obj) { id } }`,
        variables: {
          obj: {
            team_id: TEAM_A,
            name: "ds",
            db_type: "postgres",
            db_params: {},
            branches: {
              data: [
                {
                  name: "main",
                  versions: {
                    data: [
                      {
                        checksum: "c",
                        dataschemas: {
                          data: [{ name: "a.yml", code: "x", datasource_id: DS_A }],
                          on_conflict: { constraint: "dataschemas_pkey", update_columns: ["code"] },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
      // Object-relation nested on_conflict
      {
        query: `mutation ($obj: pinned_items_insert_input!) { insert_pinned_items_one(object: $obj) { id } }`,
        variables: {
          obj: {
            dashboard_id: DASH_A,
            dashboard: {
              data: { team_id: TEAM_A, name: "d" },
              on_conflict: { constraint: "dashboards_pkey", update_columns: ["name"] },
            },
          },
        },
      },
    ];

    for (const op of nestedOnConflictOps) {
      const res = await gqlPost(op, token);
      assert.equal(res.status, 403, `Expected 403 for nested on_conflict ${op.query}, got ${res.status}`);
    }
    assert.equal(forwardedRequests.length, 0);
  });

  // -------------------------------------------------------------------------
  // Red-Team Finding #3: Close /v1/graphql WebSocket upgrade bypass
  // -------------------------------------------------------------------------
  it("BLOCKS /v1/graphql WebSocket upgrades for fraiOS, WorkOS, partition-pinned Hasura, invalid, and unauthenticated clients while allowing verified unscoped Hasura UI tokens", async () => {
    const attemptWsUpgrade = (port, path, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port,
          path,
          method: "GET",
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
            ...headers,
          },
        });
        req.on("upgrade", (res, socket) => {
          socket.destroy();
          resolve({ status: res.statusCode, upgraded: true, body: "" });
        });
        req.on("response", (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode,
              upgraded: false,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        });
        req.on("error", reject);
        req.end();
      });

    const proxyPort = proxyServer.address().port;

    // First send a legacy unscoped HTTP POST request so http-proxy-middleware
    // runs once — verifies `ws: false` prevents auto-subscribing an unguarded
    // upgrade listener on the server!
    const nativeHasura = await mintHasuraToken(USER_ORG_A_ONLY);
    const warmup = await gqlPost({ query: `{ teams { id } }` }, nativeHasura);
    assert.equal(warmup.status, 200);

    const fraiosToken = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });
    const fakeWorkosToken = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "workos-multi", partition: "org-a" })).toString("base64url")}.sig`;
    const pinnedHasura = await mintHasuraToken(USER_MULTI, { partition: "org-a" });

    // 1. FraiOS token -> 403
    assert.equal(
      (await attemptWsUpgrade(proxyPort, "/v1/graphql", { Authorization: `Bearer ${fraiosToken}` })).status,
      403,
    );
    // 2. WorkOS token -> 403
    assert.equal(
      (await attemptWsUpgrade(proxyPort, "/v1/graphql", { Authorization: `Bearer ${fakeWorkosToken}` })).status,
      403,
    );
    // 3. Partition-pinned minted Hasura JWT -> 403
    assert.equal(
      (await attemptWsUpgrade(proxyPort, "/v1/graphql", { Authorization: `Bearer ${pinnedHasura}` })).status,
      403,
    );
    // 4. Forged/invalid HS256 JWT -> 403
    const forged = jwt.sign({ hasura: { "x-hasura-user-id": USER_MULTI } }, "wrong-secret");
    assert.equal(
      (await attemptWsUpgrade(proxyPort, "/v1/graphql", { Authorization: `Bearer ${forged}` })).status,
      403,
    );
    // 5. Malformed Authorization header -> 401
    assert.equal(
      (await attemptWsUpgrade(proxyPort, "/v1/graphql", { Authorization: "Bearer not-a-jwt" })).status,
      401,
    );
    // 6. Missing Authorization header (graphql-ws connection_init bypass) -> 403 by default
    assert.equal(
      (await attemptWsUpgrade(proxyPort, "/v1/graphql")).status,
      403,
    );
    // 7. Query-string evasion (/v1/graphql?bypass=1) -> 403
    assert.equal(
      (await attemptWsUpgrade(proxyPort, "/v1/graphql?bypass=1", { Authorization: `Bearer ${pinnedHasura}` })).status,
      403,
    );
    assert.equal(
      (await attemptWsUpgrade(proxyPort, "/v1/graphql?bypass=1")).status,
      403,
    );
    assert.equal(forwardedWsUpgrades.length, 0, "Zero unauthorized WS upgrades may reach Hasura");

    // 8. Verified unscoped native Hasura HS256 UI token -> 101 AND x-hasura-* stripped
    const okWs = await attemptWsUpgrade(proxyPort, "/v1/graphql", {
      Authorization: `Bearer ${nativeHasura}`,
      "x-hasura-admin-secret": "spoofed",
      "x-hasura-role": "admin",
    });
    assert.equal(okWs.upgraded, true);
    assert.equal(okWs.status, 101);
    assert.equal(forwardedWsUpgrades.length, 1);
    assert.equal(forwardedWsUpgrades[0].headers["x-hasura-admin-secret"], undefined);
    assert.equal(forwardedWsUpgrades[0].headers["x-hasura-role"], undefined);

    // 9. Explicit opt-in allowUnscopedWs: true permits unauthenticated upgrade
    //    while STILL rejecting partition-pinned tokens when Authorization is sent
    const optInApp = express();
    const optInProxy = createHasuraProxy({
      hasuraEndpoint: `${mockHasuraUrl}/v1/graphql`,
      lookupOwnership,
      allowUnscopedWs: true,
    });
    optInApp.use(optInProxy);
    let optInServer;
    await new Promise((resolve) => {
      optInServer = optInApp.listen(0, "127.0.0.1", resolve);
    });
    optInServer.on("upgrade", (req, socket, head) => {
      optInProxy.handleUpgrade(req, socket, head);
    });
    try {
      const optInPort = optInServer.address().port;
      const pinnedStillBlocked = await attemptWsUpgrade(optInPort, "/v1/graphql", {
        Authorization: `Bearer ${pinnedHasura}`,
      });
      assert.equal(pinnedStillBlocked.status, 403);

      const unauthAllowed = await attemptWsUpgrade(optInPort, "/v1/graphql");
      assert.equal(unauthAllowed.upgraded, true);
      assert.equal(unauthAllowed.status, 101);
    } finally {
      await new Promise((resolve) => optInServer.close(resolve));
    }
  });

  // -------------------------------------------------------------------------
  // Red-Team Finding #6: Block query_rewrite_rules.creator traversal
  // -------------------------------------------------------------------------
  it("BLOCKS query_rewrite_rules.creator traversal via selection, alias, _by_pk, _aggregate nodes, fragments, where, and order_by", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    const ruleId = "cccc1111-cccc-4ccc-8ccc-cccccccccccc";
    const blockedQueries = [
      // Direct selection
      { query: `query { query_rewrite_rules { id creator { id display_name account { email } } } }` },
      // Aliased selection
      { query: `query { query_rewrite_rules { id author: creator { id } } }` },
      // _by_pk selection
      { query: `query ($id: uuid!) { query_rewrite_rules_by_pk(id: $id) { id creator { id } } }`, variables: { id: ruleId } },
      // _aggregate nodes selection
      { query: `query { query_rewrite_rules_aggregate { nodes { id creator { id display_name } } } }` },
      // Inline fragment
      { query: `query { query_rewrite_rules { ... on query_rewrite_rules { creator { id } } } }` },
      // Named fragment
      { query: `query { query_rewrite_rules { ...Leak } } fragment Leak on query_rewrite_rules { creator { id } }` },
      // Inline fragment inside _aggregate nodes
      { query: `query { query_rewrite_rules_aggregate { ... on query_rewrite_rules_aggregate { nodes { ... on query_rewrite_rules { creator { id } } } } } }` },
      // where filter blind oracle (inline)
      { query: `query { query_rewrite_rules(where: { creator: { account: { email: { _ilike: "%admin%" } } } }) { id } }` },
      // where filter blind oracle (nested _and + variable)
      {
        query: `query ($w: query_rewrite_rules_bool_exp) { query_rewrite_rules(where: $w) { id } }`,
        variables: { w: { _and: [{ creator: { display_name: { _ilike: "a%" } } }] } },
      },
      // order_by side-channel
      { query: `query { query_rewrite_rules(order_by: { creator: { display_name: asc } }) { id } }` },
    ];

    for (const op of blockedQueries) {
      const res = await gqlPost(op, token);
      assert.equal(res.status, 403, `Expected 403 for ${op.query}, got ${res.status}`);
    }
    assert.equal(forwardedRequests.length, 0);

    // Legitimate query_rewrite_rules query without creator still succeeds
    const okRes = await gqlPost(
      {
        query: `query {
          query_rewrite_rules(order_by: { cube_name: asc }) {
            id cube_name dimension property_source property_key operator
          }
        }`,
      },
      token,
    );
    assert.equal(okRes.status, 200);
    assert.equal(forwardedRequests.length, 1);
  });

  // -------------------------------------------------------------------------
  // Residual Hardening R-H1: Nginx route regex + /v1/ws & /v1/graphql/ parity
  // -------------------------------------------------------------------------
  it("routes /v1/graphql, /v1/graphql/, and /v1/ws to $upstream_cubejs and blocks /v1beta1/relay in nginx default.conf.template", (t) => {
    const confPath = new URL(
      "../../../../client/nginx/default.conf.template",
      import.meta.url,
    );
    if (!fs.existsSync(confPath)) {
      t.skip("Sibling services/client directory is not present in isolated cubejs container build");
      return;
    }
    const conf = fs.readFileSync(confPath, "utf8");

    // Extract top-level location blocks inside server { ... } in file order
    const locationRe = /location\s+(=\s+|~\s+)?([^\s{]+)\s*\{([^}]*)\}/g;
    const locations = [];
    let m;
    while ((m = locationRe.exec(conf)) !== null) {
      locations.push({
        modifier: (m[1] || "").trim(),
        pattern: m[2],
        body: m[3],
      });
    }

    // Emulate Nginx location matching: exact `=` first, then first regex `~` in file order
    const resolveNginxLocation = (uri) => {
      for (const loc of locations) {
        if (loc.modifier === "=" && loc.pattern === uri) return loc;
      }
      for (const loc of locations) {
        if (loc.modifier === "~" && new RegExp(loc.pattern).test(uri)) return loc;
      }
      return locations.find((l) => l.modifier === "" && l.pattern === "/");
    };

    for (const p of [
      "/v1/graphql",
      "/v1/graphql/",
      "/v1/graphql/extra",
      "/v1/ws",
      "/v1/ws/",
      "/v1/ws/extra",
    ]) {
      const matched = resolveNginxLocation(p);
      assert.ok(matched, `Expected Nginx location match for ${p}`);
      assert.match(
        matched.body,
        /proxy_pass\s+http:\/\/\$upstream_cubejs;/,
        `Expected ${p} to route to $upstream_cubejs`,
      );
      assert.match(matched.body, /proxy_set_header\s+Upgrade\s+\$http_upgrade;/);
      assert.match(matched.body, /proxy_set_header\s+Connection\s+"Upgrade";/);
    }

    for (const p of ["/v1beta1/relay", "/v1beta1/relay/", "/v1beta1/relay/sub"]) {
      const matched = resolveNginxLocation(p);
      assert.ok(matched, `Expected Nginx location match for ${p}`);
      assert.match(
        matched.body,
        /return\s+404;/,
        `Expected ${p} to be blocked with 404 before ^/v1 fallback`,
      );
      assert.doesNotMatch(matched.body, /\$upstream_hasura/);
    }

    // Non-GraphQL Hasura endpoints still fall through to $upstream_hasura
    for (const p of ["/v1/metadata", "/v1/query"]) {
      const matched = resolveNginxLocation(p);
      assert.match(matched.body, /proxy_pass\s+http:\/\/\$upstream_hasura;/);
    }
  });

  it("enforces identical HTTP & WebSocket partition guards on /v1/graphql/, /v1/ws, and /v1/ws/", async () => {
    const attemptWsUpgrade = (port, path, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port,
          path,
          method: "GET",
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
            ...headers,
          },
        });
        req.on("upgrade", (res, socket) => {
          socket.destroy();
          resolve({ status: res.statusCode, upgraded: true });
        });
        req.on("response", (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode, upgraded: false }));
        });
        req.on("error", reject);
        req.end();
      });

    const fraiosToken = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });
    const fakeWorkosToken = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "workos-multi", partition: "org-a" })).toString("base64url")}.sig`;
    const pinnedHasura = await mintHasuraToken(USER_MULTI, { partition: "org-a" });
    const nativeHasura = await mintHasuraToken(USER_ORG_A_ONLY);

    // HTTP POST /v1/graphql/ and /v1/ws reject cross-partition targets (403)
    for (const path of ["/v1/graphql/", "/v1/ws", "/v1/ws/"]) {
      const res = await fetch(`${proxyUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${fraiosToken}`,
        },
        body: JSON.stringify({
          query: `query ($id: uuid!) { datasources_by_pk(id: $id) { id } }`,
          variables: { id: DS_B },
        }),
      });
      assert.equal(res.status, 403, `Expected 403 on POST ${path} targeting Org B`);
    }
    assert.equal(forwardedRequests.length, 0);

    // HTTP POST /v1/graphql/ for Org A normalizes cleanly to /v1/graphql
    const okSlash = await fetch(`${proxyUrl}/v1/graphql/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fraiosToken}`,
      },
      body: JSON.stringify({ query: `query { teams { id } }` }),
    });
    assert.equal(okSlash.status, 200);
    assert.equal(forwardedRequests.length, 1);

    // WebSocket upgrades on /v1/graphql/, /v1/ws, /v1/ws/ reject partition-scoped & unauth identically
    const proxyPort = proxyServer.address().port;
    const wsPaths = [
      "/v1/graphql/",
      "/v1/graphql/?bypass=1",
      "/v1/ws",
      "/v1/ws/",
      "/v1/ws?bypass=1",
    ];
    for (const p of wsPaths) {
      assert.equal(
        (await attemptWsUpgrade(proxyPort, p, { Authorization: `Bearer ${fraiosToken}` })).status,
        403,
        `FraiOS WS must be 403 on ${p}`,
      );
      assert.equal(
        (await attemptWsUpgrade(proxyPort, p, { Authorization: `Bearer ${fakeWorkosToken}` })).status,
        403,
        `WorkOS WS must be 403 on ${p}`,
      );
      assert.equal(
        (await attemptWsUpgrade(proxyPort, p, { Authorization: `Bearer ${pinnedHasura}` })).status,
        403,
        `Partition-pinned Hasura WS must be 403 on ${p}`,
      );
      assert.equal(
        (await attemptWsUpgrade(proxyPort, p, { Authorization: "Bearer malformed" })).status,
        401,
        `Malformed auth WS must be 401 on ${p}`,
      );
      assert.equal(
        (await attemptWsUpgrade(proxyPort, p)).status,
        403,
        `Unauthenticated WS must be 403 on ${p}`,
      );
    }
    assert.equal(forwardedWsUpgrades.length, 0);

    // Verified unscoped native Hasura UI token succeeds on /v1/ws/ and /v1/graphql/ and strips trailing slash + x-hasura-*
    const okWs = await attemptWsUpgrade(proxyPort, "/v1/ws/", {
      Authorization: `Bearer ${nativeHasura}`,
      "x-hasura-admin-secret": "spoofed",
    });
    assert.equal(okWs.upgraded, true);
    assert.equal(okWs.status, 101);
    assert.equal(forwardedWsUpgrades.length, 1);
    assert.equal(forwardedWsUpgrades[0].url, "/v1/ws");
    assert.equal(forwardedWsUpgrades[0].headers["x-hasura-admin-secret"], undefined);
  });

  // -------------------------------------------------------------------------
  // LOW #12: manage_query_rewrite_rule 403 & update_users_many "users:self"
  // -------------------------------------------------------------------------
  it("BLOCKS manage_query_rewrite_rule under partition-scoped tokens while permitting legacy unscoped Hasura token", async () => {
    const fraiosToken = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });
    const pinnedHasura = await mintHasuraToken(USER_MULTI, { partition: "org-a" });
    const nativeHasura = await mintHasuraToken(USER_ORG_A_ONLY);

    const mutation = {
      query: `mutation {
        manage_query_rewrite_rule(
          action: "create",
          cube_name: "Orders",
          dimension: "org_id",
          property_source: "team",
          property_key: "org_id"
        ) { success rule_id }
      }`,
    };

    assert.equal((await gqlPost(mutation, fraiosToken)).status, 403);
    assert.equal((await gqlPost(mutation, pinnedHasura)).status, 403);
    assert.equal(forwardedRequests.length, 0);

    // Unscoped native Hasura token (portal admin UI) still passes through
    assert.equal((await gqlPost(mutation, nativeHasura)).status, 200);
    assert.equal(forwardedRequests.length, 1);
  });

  it("enforces users:self on update_users_many and blocks sharing $where between users reads and update_users_many", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    // Sharing $w between users(...) read filter ("users") and update_users_many ("users:self") -> 403!
    const sharedEvil = await gqlPost(
      {
        query: `mutation ($w: users_bool_exp!) {
          update_teams(where: {}, _set: {}) { returning { members { user { id } } } }
          update_users_many(updates: [{ where: $w, _set: { display_name: "pwned" } }]) {
            returning { id members { team { members { user { id } } } } }
          }
          a: update_users_many(updates: [{ where: $w, _set: { display_name: "pwned" } }]) { affected_rows }
        }`,
        variables: { w: {} },
      },
      token,
    );
    // Sharing $w between two update_users_many calls uses "users:self" consistently -> allowed & strictly self-scoped!
    assert.equal(sharedEvil.status, 200);
    assert.deepEqual(forwardedRequests[0].body.variables.w, {
      id: { _eq: USER_MULTI },
    });

    forwardedRequests = [];
    // Sharing $w between a nested `users(where: $w)` (table "users") and `update_users_many(updates: [{ where: $w }])` ("users:self") -> 403!
    const crossTableShare = await gqlPost(
      {
        query: `mutation ($w: users_bool_exp!) {
          update_teams(where: {}, _set: {}) {
            returning {
              users(where: $w) { id }
            }
          }
          update_users_many(updates: [{ where: $w, _set: { display_name: "pwned" } }]) {
            affected_rows
          }
        }`,
        variables: { w: { display_name: { _ilike: "%" } } },
      },
      token,
    );
    assert.equal(crossTableShare.status, 403);
    assert.equal(forwardedRequests.length, 0);

    // Sharing $w between update_users and update_users_many (both "users:self") -> allowed & self-scoped
    const selfShare = await gqlPost(
      {
        query: `mutation ($w: users_bool_exp!) {
          update_users(where: $w, _set: { display_name: "Me" }) { affected_rows }
          update_users_many(updates: [{ where: $w, _set: { display_name: "Me2" } }]) { affected_rows }
        }`,
        variables: { w: { display_name: { _neq: "" } } },
      },
      token,
    );
    assert.equal(selfShare.status, 200);
    assert.deepEqual(forwardedRequests[0].body.variables.w, {
      _and: [{ id: { _eq: USER_MULTI } }, { display_name: { _neq: "" } }],
    });
  });

  // -------------------------------------------------------------------------
  // P0/P1: Multi-partition hasuraTokenForUser cache isolation & invalidate(userId)
  // -------------------------------------------------------------------------
  it("isolates hasuraTokenForUser cache per partition without invalidateAll() and evicts all user partitions on invalidate(userId)", async () => {
    // Do NOT call mintedTokenCache.invalidateAll() between partition calls!
    const tokA = await hasuraTokenForUser(USER_MULTI, { partition: "org-a" });
    const tokB = await hasuraTokenForUser(USER_MULTI, { partition: "org-b" });
    const tokUnscoped = await hasuraTokenForUser(USER_MULTI);
    const tokOtherUser = await hasuraTokenForUser(USER_ORG_A_ONLY, {
      partition: "org-a",
    });

    assert.notEqual(tokA, tokB, "org-a and org-b must receive distinct JWTs");
    assert.notEqual(tokA, tokUnscoped);
    assert.notEqual(tokB, tokUnscoped);

    const decodedA = jwt.verify(tokA, TEST_JWT_KEY, { algorithms: ["HS256"] });
    const decodedB = jwt.verify(tokB, TEST_JWT_KEY, { algorithms: ["HS256"] });
    const decodedUnscoped = jwt.verify(tokUnscoped, TEST_JWT_KEY, {
      algorithms: ["HS256"],
    });
    assert.equal(decodedA.hasura["x-hasura-partition"], "org-a");
    assert.equal(decodedB.hasura["x-hasura-partition"], "org-b");
    assert.equal(decodedUnscoped.hasura["x-hasura-partition"], undefined);

    // Subsequent call for org-a returns cached token
    assert.equal(
      await hasuraTokenForUser(USER_MULTI, { partition: "org-a" }),
      tokA,
    );
    assert.equal(
      await hasuraTokenForUser(USER_MULTI, { partition: "org-b" }),
      tokB,
    );

    // mintedTokenCache.invalidate(USER_MULTI) evicts ALL partitions + unscoped for USER_MULTI
    mintedTokenCache.invalidate(USER_MULTI);
    assert.equal(mintedTokenCache.get(`${USER_MULTI}::org-a`), null);
    assert.equal(mintedTokenCache.get(`${USER_MULTI}::org-b`), null);
    assert.equal(mintedTokenCache.get(USER_MULTI), null);
    // Other user's partition-scoped token remains untouched
    assert.equal(
      mintedTokenCache.get(`${USER_ORG_A_ONLY}::org-a`),
      tokOtherUser,
    );
  });

  // -------------------------------------------------------------------------
  // P0/P1: defaultLookupRecordOwnership & OWNERSHIP_QUERIES + fail-closed on errors
  // -------------------------------------------------------------------------
  it("validates every OWNERSHIP_QUERIES entry and fails closed on GraphQL errors or unsupported tables", async () => {
    const sampleRows = {
      versions: { versions_by_pk: { id: VER_A, branch: { datasource: { team_id: TEAM_A } } } },
      dataschemas: { dataschemas_by_pk: { id: FILE_A, datasource: { team_id: TEAM_A } } },
      request_logs: { request_logs_by_pk: { id: LOG_A, datasource: { team_id: TEAM_A } } },
      request_event_logs: { request_event_logs_by_pk: { id: EVLOG_A, request_log: { datasource: { team_id: TEAM_A } } } },
      sql_credentials: { sql_credentials_by_pk: { id: CRED_A, datasource: { team_id: TEAM_A } } },
      access_lists: { access_lists_by_pk: { id: AL_A, team_id: TEAM_A } },
      members: { members_by_pk: { id: MEM_A, team_id: TEAM_A } },
      member_roles: { member_roles_by_pk: { id: MR_A, member: { team_id: TEAM_A } } },
      explorations: { explorations_by_pk: { id: EXP_A, datasource: { team_id: TEAM_A } } },
      dashboards: { dashboards_by_pk: { id: DASH_A, team_id: TEAM_A } },
      pinned_items: { pinned_items_by_pk: { id: PIN_A, dashboard: { team_id: TEAM_A } } },
      alerts: { alerts_by_pk: { id: ALERT_A, team_id: TEAM_A } },
      reports: { reports_by_pk: { id: REP_A, team_id: TEAM_A } },
      users: { users_by_pk: { id: USER_MULTI, members: [{ team_id: TEAM_A }, { team_id: TEAM_B }] } },
      auth_accounts: { auth_accounts_by_pk: { id: "acc-1", user_id: USER_MULTI, user: { members: [{ team_id: TEAM_A }] } } },
      datasources: { datasources_by_pk: { id: DS_A, team_id: TEAM_A } },
      branches: { branches_by_pk: { id: BR_A, datasource: { team_id: TEAM_A } } },
      teams: { teams_by_pk: { id: TEAM_A } },
    };

    const allTables = Object.keys(OWNERSHIP_QUERIES);
    assert.deepEqual(
      [...allTables].sort(),
      Object.keys(sampleRows).sort(),
      "All OWNERSHIP_QUERIES tables must be covered",
    );

    try {
      for (const table of allTables) {
        const spec = OWNERSHIP_QUERIES[table];
        // Valid GraphQL syntax
        assert.doesNotThrow(() => parse(spec.query), `Invalid GraphQL in OWNERSHIP_QUERIES.${table}`);

        // Existing row extraction via defaultLookupRecordOwnership
        fetchGraphQLMock.mock.mockImplementation(async () => ({
          data: sampleRows[table],
        }));
        const found = await defaultLookupRecordOwnership(table, "00000000-0000-4000-8000-000000000001");
        assert.equal(found.exists, true, `${table} should report exists: true`);
        assert.ok(found.teamIds.includes(TEAM_A), `${table} should include TEAM_A`);
        if (table === "users" || table === "auth_accounts") {
          assert.equal(found.userId, USER_MULTI, `${table} should extract userId`);
        }

        // Missing row extraction
        const nullKey = Object.keys(sampleRows[table])[0];
        fetchGraphQLMock.mock.mockImplementation(async () => ({
          data: { [nullKey]: null },
        }));
        const missing = await defaultLookupRecordOwnership(table, "00000000-0000-4000-8000-000000000002");
        assert.equal(missing.exists, false);
        assert.deepEqual(missing.teamIds, []);
      }

      // Unsupported table -> 403
      await assert.rejects(
        () => defaultLookupRecordOwnership("audit_logs", "00000000-0000-4000-8000-000000000001"),
        (err) => err instanceof GraphQLPartitionError && err.status === 403,
      );

      // Fail-closed (503) when Hasura returns GraphQL errors (never misreported as exists: false)
      fetchGraphQLMock.mock.mockImplementation(async () => ({
        data: null,
        errors: [{ message: "permission denied" }],
      }));
      await assert.rejects(
        () => defaultLookupRecordOwnership("datasources", DS_B),
        (err) => err instanceof GraphQLPartitionError && err.status === 503,
      );

      // Fail-closed (503) through enforceGraphQLPartition on upsert-by-ID when ownership lookup errors
      await assert.rejects(
        () =>
          enforceGraphQLPartition(
            {
              query: `mutation ($obj: datasources_insert_input!) {
                insert_datasources_one(
                  object: $obj,
                  on_conflict: { constraint: datasources_pkey, update_columns: [name] }
                ) { id }
              }`,
              variables: {
                obj: {
                  id: DS_B,
                  team_id: TEAM_A,
                  name: "hijack",
                  db_type: "postgres",
                  db_params: {},
                },
              },
            },
            {
              userId: USER_MULTI,
              allowedTeamIds: new Set([TEAM_A]),
              allowedDatasourceIds: new Set([DS_A]),
              allowedBranchIds: new Set([BR_A]),
            },
          ),
        (err) => err instanceof GraphQLPartitionError && err.status === 503,
      );

      // Fail-closed (503) when fetchGraphQL throws a network error on DB-backed *_by_pk lookup
      fetchGraphQLMock.mock.mockImplementation(async () => {
        throw new Error("ECONNREFUSED");
      });
      await assert.rejects(
        () =>
          enforceGraphQLPartition(
            {
              query: `query ($id: uuid!) { dataschemas_by_pk(id: $id) { id } }`,
              variables: { id: FILE_A },
            },
            {
              userId: USER_MULTI,
              allowedTeamIds: new Set([TEAM_A]),
              allowedDatasourceIds: new Set([DS_A]),
              allowedBranchIds: new Set([BR_A]),
            },
          ),
        (err) => err instanceof GraphQLPartitionError && err.status === 503,
      );
    } finally {
      fetchGraphQLMock.mock.mockImplementation(defaultFetchGraphQLImpl);
    }
  });

  // -------------------------------------------------------------------------
  // HIGH H11: Block $__proto__, $constructor, $prototype variable bypass
  // -------------------------------------------------------------------------
  it("BLOCKS $__proto__, $constructor, and $prototype variable attacks and guarantees serialized JSON variables carry partition predicates", async () => {
    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    for (const badVar of ["__proto__", "constructor", "prototype"]) {
      // Attack 1: variable defined in operation and referenced in where
      const resWhere = await gqlPost(
        {
          query: `query ($${badVar}: datasources_bool_exp) { datasources(where: $${badVar}) { id name } }`,
          variables: {},
        },
        token,
      );
      assert.equal(
        resWhere.status,
        400,
        `Expected 400 for $${badVar} where variable attack`,
      );

      // Attack 2: rawVariables contains forbidden own key (sent via raw JSON string)
      const rawRes = await fetch(`${proxyUrl}/v1/graphql`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: `{"query":"query ($w: datasources_bool_exp) { datasources(where: $w) { id } }","variables":{"${badVar}":{}}}`,
      });
      assert.equal(
        rawRes.status,
        400,
        `Expected 400 for rawVariables key "${badVar}"`,
      );

      // Attack 3: forbidden variable inside on_conflict or update_*_many
      const resUpd = await gqlPost(
        {
          query: `mutation ($${badVar}: [branches_updates!]!) { update_branches_many(updates: $${badVar}) { affected_rows } }`,
          variables: {},
        },
        token,
      );
      assert.equal(
        resUpd.status,
        400,
        `Expected 400 for $${badVar} in update_branches_many`,
      );
    }
    assert.equal(forwardedRequests.length, 0);

    // Positive verification: normal variable predicate survives JSON.stringify intact
    const rewritten = await enforceGraphQLPartition(
      {
        query: `query ($w: datasources_bool_exp) { datasources(where: $w) { id } }`,
        variables: {},
      },
      {
        userId: USER_MULTI,
        allowedTeamIds: new Set([TEAM_A]),
        allowedDatasourceIds: new Set([DS_A]),
        allowedBranchIds: new Set([BR_A]),
      },
    );
    const roundTripped = JSON.parse(JSON.stringify(rewritten));
    assert.deepEqual(roundTripped.variables.w, { team_id: { _in: [TEAM_A] } });
  });

  // -------------------------------------------------------------------------
  // MEDIUM #5: sql_credentials user_id binding (Hasura metadata + guard)
  // -------------------------------------------------------------------------
  it("enforces sql_credentials user_id binding in both Hasura metadata and graphqlPartitionGuard", async () => {
    const tablesYamlPath = new URL(
      "../../../../hasura/metadata/tables.yaml",
      import.meta.url,
    );
    if (fs.existsSync(tablesYamlPath)) {
      const tablesYaml = fs.readFileSync(tablesYamlPath, "utf8");
      const sqlCredStart = tablesYaml.indexOf("- table:\n    name: sql_credentials");
      assert.ok(sqlCredStart >= 0, "sql_credentials table entry must exist");
      const insertStart = tablesYaml.indexOf("insert_permissions:", sqlCredStart);
      const selectStart = tablesYaml.indexOf("select_permissions:", insertStart);
      const insertBlock = tablesYaml.slice(insertStart, selectStart);
      assert.match(insertBlock, /check:\s*\n\s+_and:/, "sql_credentials insert check must use _and, not _or");
      assert.doesNotMatch(insertBlock, /_or:/);
      assert.match(insertBlock, /user_id:\s*\n\s+_eq: X-Hasura-User-Id/);
      assert.match(insertBlock, /datasource:\s*\n\s+team:\s*\n\s+members:\s*\n\s+user_id:\s*\n\s+_eq: X-Hasura-User-Id/);
    }

    const token = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
    });

    // Impersonating another user_id in insert_sql_credentials_one -> 403!
    const spoofRes = await gqlPost(
      {
        query: `mutation ($obj: sql_credentials_insert_input!) { insert_sql_credentials_one(object: $obj) { id } }`,
        variables: {
          obj: {
            datasource_id: DS_A,
            user_id: USER_ORG_A_ONLY, // NOT caller USER_MULTI!
            username: "spoof",
            password: "secret",
          },
        },
      },
      token,
    );
    assert.equal(spoofRes.status, 403);
    assert.equal(forwardedRequests.length, 0);

    // Caller's own user_id on Org A datasource -> 200
    const ownRes = await gqlPost(
      {
        query: `mutation ($obj: sql_credentials_insert_input!) { insert_sql_credentials_one(object: $obj) { id } }`,
        variables: {
          obj: {
            datasource_id: DS_A,
            user_id: USER_MULTI,
            username: "legit",
            password: "secret",
          },
        },
      },
      token,
    );
    assert.equal(ownRes.status, 200);
    assert.equal(forwardedRequests.length, 1);
  });

  // -------------------------------------------------------------------------
  // MEDIUM #6: Read-only siteMcp OAuth token blocked on GraphQL mutations
  // -------------------------------------------------------------------------
  it("BLOCKS GraphQL mutations for read-only siteMcp tokens while allowing GraphQL queries and writable siteMcp tokens", async () => {
    const readOnlyMcpToken = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
      provider: "mcp-oauth",
      scope: "mcp:manage:dashboards mcp:manage:read",
    });
    const writableMcpToken = await signFraiOS({
      userId: "fraios-multi",
      email: "multi@example.com",
      accountId: "acc-org-a",
      partition: "org-a",
      provider: "mcp-oauth",
      scope: "mcp:manage:dashboards",
    });

    const mutation = {
      query: `mutation ($id: uuid!) { update_branches_by_pk(pk_columns: { id: $id }, _set: { name: "renamed" }) { id } }`,
      variables: { id: BR_A },
    };
    const query = {
      query: `query ($id: uuid!) { branches_by_pk(id: $id) { id } }`,
      variables: { id: BR_A },
    };

    // Read-only MCP token -> mutation blocked (403), query allowed (200)
    assert.equal((await gqlPost(mutation, readOnlyMcpToken)).status, 403);
    assert.equal(forwardedRequests.length, 0);
    assert.equal((await gqlPost(query, readOnlyMcpToken)).status, 200);
    assert.equal(forwardedRequests.length, 1);

    // Writable MCP token -> mutation allowed (200)
    assert.equal((await gqlPost(mutation, writableMcpToken)).status, 200);
    assert.equal(forwardedRequests.length, 2);
  });
});
