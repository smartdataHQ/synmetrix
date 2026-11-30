import { describe, it, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";

// Mock fetchGraphQL before importing module under test
const fetchGraphQLMock = mock.fn();
mock.module("../graphql.js", {
  namedExports: { fetchGraphQL: fetchGraphQLMock },
});
mock.module("../workosAuth.js", {
  namedExports: {
    fetchWorkOSUserProfile: mock.fn(),
    detectTokenType: mock.fn(),
    verifyWorkOSToken: mock.fn(),
    verifyFraiOSToken: mock.fn(),
  },
});

const {
  provisionUserFromFraiOS,
  getWorkosSubCacheEntry,
  buildWorkosSubCacheKey,
  invalidateUserCache,
  invalidateWorkosSubCache,
} = await import("../dataSourceHelpers.js");

describe("provisionUserFromFraiOS", () => {
  beforeEach(() => {
    fetchGraphQLMock.mock.resetCalls();
    invalidateWorkosSubCache(null); // clear cache between tests
  });

  it("returns userId when account found by email", async () => {
    fetchGraphQLMock.mock.mockImplementation(async (query) => {
      if (query.includes("FindAccountByEmail")) {
        return {
          data: {
            accounts: [{ id: "acc-1", user_id: "user-uuid-1", email: "a@bonus.is" }],
          },
        };
      }
      if (query.includes("FindTeamByName")) {
        return { data: { teams: [{ id: "team-1", user_id: "user-uuid-1" }] } };
      }
      if (query.includes("CreateMember")) {
        return { data: { insert_members_one: null } };
      }
      if (query.includes("FindMember")) {
        return {
          data: {
            members: [{ id: "member-1", member_roles: [{ id: "role-1" }] }],
          },
        };
      }
      return { data: {} };
    });

    const userId = await provisionUserFromFraiOS({
      userId: "fraios-user-1",
      email: "a@bonus.is",
      accountId: "org-1",
      partition: "bonus.is",
    });

    assert.equal(userId, "user-uuid-1");
  });

  it("provisions new user when no account found", async () => {
    fetchGraphQLMock.mock.mockImplementation(async (query) => {
      if (query.includes("FindAccountByEmail")) {
        return { data: { accounts: [] } };
      }
      if (query.includes("CreateUser")) {
        return { data: { insert_users_one: { id: "new-user-uuid" } } };
      }
      if (query.includes("CreateAccount")) {
        return { data: { insert_auth_accounts_one: { id: "acc-new", user_id: "new-user-uuid" } } };
      }
      if (query.includes("FindTeamByName")) {
        return { data: { teams: [] } };
      }
      if (query.includes("CreateTeam")) {
        return { data: { insert_teams_one: { id: "team-new" } } };
      }
      if (query.includes("CreateMember")) {
        return { data: { insert_members_one: { id: "member-new" } } };
      }
      if (query.includes("CreateMemberRole")) {
        return { data: { insert_member_roles_one: { id: "role-new" } } };
      }
      return { data: {} };
    });

    const userId = await provisionUserFromFraiOS({
      userId: "fraios-user-2",
      email: "b@bonus.is",
      accountId: "org-2",
      partition: "bonus.is",
    });

    assert.equal(userId, "new-user-uuid");
  });

  it("uses cache on second call with same fraios userId", async () => {
    let callCount = 0;
    fetchGraphQLMock.mock.mockImplementation(async (query) => {
      if (query.includes("FindAccountByEmail")) {
        callCount++;
        return {
          data: {
            accounts: [{ id: "acc-3", user_id: "user-uuid-3", email: "c@bonus.is" }],
          },
        };
      }
      if (query.includes("FindTeamByName")) {
        return { data: { teams: [{ id: "team-3" }] } };
      }
      if (query.includes("CreateMember")) {
        return { data: { insert_members_one: null } };
      }
      if (query.includes("FindMember")) {
        return {
          data: { members: [{ id: "m-3", member_roles: [{ id: "r-3" }] }] },
        };
      }
      return { data: {} };
    });

    const payload = {
      userId: "fraios-user-3",
      email: "c@bonus.is",
      accountId: "org-3",
      partition: "bonus.is",
    };

    await provisionUserFromFraiOS(payload);
    await provisionUserFromFraiOS(payload);

    assert.equal(callCount, 1, "should hit cache on second call");
  });

  const provisionCalls = () =>
    fetchGraphQLMock.mock.calls.filter((c) =>
      c.arguments[0].includes("ProvisionTeamDatasources")
    );

  it("gives a team it creates default datasources, and still logs in when that fails", async () => {
    fetchGraphQLMock.mock.mockImplementation(async (query) => {
      if (query.includes("ProvisionTeamDatasources")) {
        throw new Error("actions service down");
      }
      if (query.includes("FindAccountByEmail")) {
        return {
          data: {
            accounts: [{ id: "acc-4", user_id: "user-uuid-4", email: "d@new.is" }],
          },
        };
      }
      if (query.includes("FindTeamByName")) {
        return { data: { teams: [] } };
      }
      if (query.includes("CreateTeam")) {
        return { data: { insert_teams_one: { id: "team-new" } } };
      }
      if (query.includes("CreateMember")) {
        return { data: { insert_members_one: { id: "member-new" } } };
      }
      return { data: {} };
    });

    const userId = await provisionUserFromFraiOS({
      userId: "fraios-user-4",
      email: "d@new.is",
      accountId: "org-4",
      partition: "new.is",
    });

    assert.equal(userId, "user-uuid-4");
    assert.equal(provisionCalls().length, 1);
    assert.deepEqual(provisionCalls()[0].arguments[1], { team_id: "team-new" });
  });

  it("does not provision datasources for a team that already exists", async () => {
    fetchGraphQLMock.mock.mockImplementation(async (query) => {
      if (query.includes("FindAccountByEmail")) {
        return {
          data: {
            accounts: [{ id: "acc-5", user_id: "user-uuid-5", email: "e@bonus.is" }],
          },
        };
      }
      if (query.includes("FindTeamByName")) {
        return { data: { teams: [{ id: "team-5" }] } };
      }
      if (query.includes("CreateMember")) {
        return { data: { insert_members_one: { id: "member-5" } } };
      }
      return { data: {} };
    });

    await provisionUserFromFraiOS({
      userId: "fraios-user-5",
      email: "e@bonus.is",
      accountId: "org-5",
      partition: "bonus.is",
    });

    assert.equal(provisionCalls().length, 0);
  });

  it("re-runs ensureTeamMembership when same user switches partition (org-a -> org-b) instead of returning stale org-a cache hit", async () => {
    const teamLookups = [];
    const memberCreates = [];
    fetchGraphQLMock.mock.mockImplementation(async (query, vars = {}) => {
      if (query.includes("FindAccountByEmail")) {
        return {
          data: {
            accounts: [{ id: "acc-multi", user_id: "user-uuid-multi", email: "multi@example.com" }],
          },
        };
      }
      if (query.includes("FindTeamByName")) {
        teamLookups.push(vars.name);
        return {
          data: {
            teams: [{ id: vars.name === "org-b" ? "team-b" : "team-a" }],
          },
        };
      }
      if (query.includes("CreateMember(")) {
        memberCreates.push(vars.team_id);
        return { data: { insert_members_one: { id: `member-${vars.team_id}` } } };
      }
      if (query.includes("CreateMemberRole")) {
        return { data: { insert_member_roles_one: { id: "role-1" } } };
      }
      return { data: {} };
    });

    const userIdA = await provisionUserFromFraiOS({
      userId: "fraios-multi-org",
      email: "multi@example.com",
      accountId: "org-a",
      partition: "org-a",
    });
    assert.equal(userIdA, "user-uuid-multi");

    // Second call with SAME org-a hits cache (no extra FindTeamByName)
    await provisionUserFromFraiOS({
      userId: "fraios-multi-org",
      email: "multi@example.com",
      accountId: "org-a",
      partition: "  ORG-A  ",
    });
    assert.deepEqual(teamLookups, ["org-a"]);

    // Switching to org-b within TTL MUST NOT hit org-a cache — must reconcile org-b membership!
    const userIdB = await provisionUserFromFraiOS({
      userId: "fraios-multi-org",
      email: "multi@example.com",
      accountId: "org-b",
      partition: "org-b",
    });
    assert.equal(userIdB, "user-uuid-multi");
    assert.deepEqual(teamLookups, ["org-a", "org-b"]);
    assert.deepEqual(memberCreates, ["team-a", "team-b"]);

    // Both composite keys are cached and evicted together by invalidateUserCache(userId)
    assert.equal(
      getWorkosSubCacheEntry(buildWorkosSubCacheKey("fraios-multi-org", "org-a", "member"))?.userId,
      "user-uuid-multi",
    );
    assert.equal(
      getWorkosSubCacheEntry(buildWorkosSubCacheKey("fraios-multi-org", "org-b", "member"))?.userId,
      "user-uuid-multi",
    );

    invalidateUserCache("user-uuid-multi");
    assert.equal(
      getWorkosSubCacheEntry(buildWorkosSubCacheKey("fraios-multi-org", "org-a", "member")),
      null,
    );
    assert.equal(
      getWorkosSubCacheEntry(buildWorkosSubCacheKey("fraios-multi-org", "org-b", "member")),
      null,
    );
  });

  it("re-runs ensureTeamMembership when same user switches from member to admin role (row-type-pipeline) on same partition", async () => {
    const roleGrants = [];
    fetchGraphQLMock.mock.mockImplementation(async (query, vars = {}) => {
      if (query.includes("FindAccountByEmail")) {
        return {
          data: {
            accounts: [{ id: "acc-pipe", user_id: "user-uuid-pipe", email: "pipe@example.com" }],
          },
        };
      }
      if (query.includes("FindTeamByName")) {
        return { data: { teams: [{ id: "team-a" }] } };
      }
      if (query.includes("CreateMember(")) {
        return { data: { insert_members_one: null } };
      }
      if (query.includes("FindMember")) {
        return {
          data: {
            members: [
              { id: "member-pipe", member_roles: [{ id: "r-m", team_role: "member" }] },
            ],
          },
        };
      }
      if (query.includes("CreateMemberRole")) {
        roleGrants.push(vars.team_role);
        return { data: { insert_member_roles_one: { id: "r-admin" } } };
      }
      return { data: {} };
    });

    // First call as regular member -> already has member role, no admin grant
    await provisionUserFromFraiOS({
      userId: "fraios-pipe",
      email: "pipe@example.com",
      accountId: "org-a",
      partition: "org-a",
      provider: "chat",
    });
    assert.deepEqual(roleGrants, []);

    // Second call with provider="row-type-pipeline" (teamRole="admin") on SAME partition
    // MUST bypass the member cache entry and grant admin role!
    await provisionUserFromFraiOS({
      userId: "fraios-pipe",
      email: "pipe@example.com",
      accountId: "org-a",
      partition: "org-a",
      provider: "row-type-pipeline",
    });
    assert.deepEqual(roleGrants, ["admin"]);

    // invalidateWorkosSubCache with bare externalId evicts BOTH member and admin entries
    invalidateWorkosSubCache("fraios-pipe");
    assert.equal(
      getWorkosSubCacheEntry(buildWorkosSubCacheKey("fraios-pipe", "org-a", "member")),
      null,
    );
    assert.equal(
      getWorkosSubCacheEntry(buildWorkosSubCacheKey("fraios-pipe", "org-a", "admin")),
      null,
    );
  });

  it("refuses to join or overwrite an existing team bound to a different settings.partition (fails closed 403)", async () => {
    let createMemberCalls = 0;
    fetchGraphQLMock.mock.mockImplementation(async (query) => {
      if (query.includes("FindAccountByEmail")) {
        return {
          data: {
            accounts: [{ id: "acc-hijack", user_id: "user-hijack", email: "u@org-a.com" }],
          },
        };
      }
      if (query.includes("FindTeamByName")) {
        return {
          data: {
            teams: [
              {
                id: "team-victim",
                user_id: "victim-owner",
                settings: { partition: "org-b" },
              },
            ],
          },
        };
      }
      if (query.includes("CreateMember")) {
        createMemberCalls++;
        return { data: { insert_members_one: { id: "m-bad" } } };
      }
      return { data: {} };
    });

    await assert.rejects(
      () =>
        provisionUserFromFraiOS({
          userId: "fraios-hijack",
          email: "u@org-a.com",
          accountId: "acc-org-a",
          partition: "org-a",
        }),
      (err) => err.status === 403 && /partition/i.test(err.message),
    );
    assert.equal(createMemberCalls, 0, "must never add caller to a foreign-partition team");
    assert.equal(
      getWorkosSubCacheEntry(buildWorkosSubCacheKey("fraios-hijack", "org-a", "member")),
      null,
      "failed provisioning must not be cached",
    );
  });
});
