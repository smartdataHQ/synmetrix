import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { canInvite } from "../inviteTeamMember.js";
import { canCreateTeam } from "../createTeam.js";

const OWNER = "11111111-1111-4111-8111-111111111111";
const MEMBER = "22222222-2222-4222-8222-222222222222";
const OUTSIDER = "33333333-3333-4333-8333-333333333333";

const team = {
  id: "team-1",
  members: [
    { id: "m1", user_id: OWNER, member_roles: [{ team_role: "owner" }] },
    { id: "m2", user_id: MEMBER, member_roles: [{ team_role: "member" }] },
  ],
};

const notAdmin = { portalAdmin: async () => false };
const admin = { portalAdmin: async () => true };

describe("invite_team_member authorization", () => {
  it("allows the team owner", async () => {
    assert.equal(await canInvite({ team, userId: OWNER }, notAdmin), true);
  });

  it("refuses a plain member", async () => {
    assert.equal(await canInvite({ team, userId: MEMBER }, notAdmin), false);
  });

  it("refuses a non-member (previously skipped the check)", async () => {
    assert.equal(await canInvite({ team, userId: OUTSIDER }, notAdmin), false);
  });

  it("refuses when the team does not exist", async () => {
    assert.equal(await canInvite({ team: null, userId: OWNER }, admin), false);
  });

  it("refuses a team with no members unless portal admin", async () => {
    const empty = { id: "team-2", members: [] };
    assert.equal(await canInvite({ team: empty, userId: OUTSIDER }, notAdmin), false);
    assert.equal(await canInvite({ team: empty, userId: OUTSIDER }, admin), true);
  });

  it("allows a portal admin who is not a member", async () => {
    assert.equal(await canInvite({ team, userId: OUTSIDER }, admin), true);
  });
});

describe("create_team authorization", () => {
  it("refuses a user-invoked action from a non-admin", async () => {
    assert.equal(
      await canCreateTeam({ "x-hasura-user-id": OUTSIDER }, notAdmin),
      false
    );
  });

  it("allows a portal admin", async () => {
    assert.equal(await canCreateTeam({ "x-hasura-user-id": OWNER }, admin), true);
  });

  it("allows an admin-secret caller (role admin)", async () => {
    assert.equal(
      await canCreateTeam(
        { "x-hasura-role": "admin", "x-hasura-user-id": OUTSIDER },
        notAdmin
      ),
      true
    );
  });

  it("does not trust a user-role caller that is not a portal admin", async () => {
    assert.equal(
      await canCreateTeam(
        { "x-hasura-role": "user", "x-hasura-user-id": OUTSIDER },
        notAdmin
      ),
      false
    );
  });

  it("allows the users-insert event trigger (no session)", async () => {
    assert.equal(await canCreateTeam(undefined, notAdmin), true);
  });
});

describe("send_test_alert authorization", () => {
  it("refuses without a caller token (never reads with the admin secret)", async () => {
    const { default: sendTestAlert } = await import("../sendTestAlert.js");
    const res = await sendTestAlert(
      { "x-hasura-user-id": OUTSIDER },
      {
        explorationId: "44444444-4444-4444-8444-444444444444",
        deliveryType: "WEBHOOK",
        deliveryConfig: { url: "https://attacker.example/hook" },
      },
      {}
    );
    assert.equal(res.error, true);
  });
});

describe("export_data_models authorization", () => {
  it("refuses without a caller token (never reads with the admin secret)", async () => {
    const { default: exportDataModels } = await import("../exportDataModels.js");
    const res = await exportDataModels(
      { "x-hasura-user-id": OUTSIDER },
      { branch_id: "55555555-5555-4555-8555-555555555555" },
      {}
    );
    assert.equal(res.error, true);
  });
});

describe("update_team_settings & update_team_properties partition immutability", () => {
  it("updateTeamSettings unconditionally rejects partition mutations for owners and portal admins", async () => {
    const { default: updateTeamSettings } = await import("../updateTeamSettings.js");
    let gqlCalls = 0;
    const deps = {
      fetchGraphQL: async () => {
        gqlCalls++;
        return { data: {} };
      },
      isPortalAdmin: async () => true,
      invalidateAllUserCaches: () => {},
    };

    for (const payload of [
      { partition: "org-b" },
      { PARTITION: "org-b" },
      { " Partition ": null },
    ]) {
      const res = await updateTeamSettings(
        { "x-hasura-user-id": OWNER },
        { team_id: "team-1", settings: payload },
        {},
        deps
      );
      assert.equal(res.code, "forbidden");
    }
    assert.equal(gqlCalls, 0, "must never call Hasura when partition key is present");
  });

  it("updateTeamSettings allows non-partition updates and preserves existing partition", async () => {
    const { default: updateTeamSettings } = await import("../updateTeamSettings.js");
    let savedSettings = null;
    const deps = {
      fetchGraphQL: async (query, vars) => {
        if (query.includes("GetTeamSettings")) {
          return { data: { teams_by_pk: { settings: { partition: "org-a" } } } };
        }
        if (query.includes("update_teams_by_pk")) {
          savedSettings = vars.settings;
          return { data: { update_teams_by_pk: { id: "team-1", settings: vars.settings } } };
        }
        return { data: { members: [{ member_roles: [{ team_role: "owner" }] }], query_rewrite_rules: [] } };
      },
      isPortalAdmin: async () => false,
      invalidateAllUserCaches: () => {},
    };

    const res = await updateTeamSettings(
      { "x-hasura-user-id": OWNER },
      { team_id: "team-1", settings: { default_models: { opt_out: ["semantic_events"] } } },
      {},
      deps
    );
    assert.equal(res.code, "ok");
    assert.deepEqual(savedSettings, {
      partition: "org-a",
      default_models: { opt_out: ["semantic_events"] },
    });
  });

  it("updateTeamProperties rejects partition mutations and preserves existing partition when omitted", async () => {
    const { default: updateTeamProperties } = await import("../updateTeamProperties.js");
    let savedSettings = null;
    let mutationCalls = 0;
    const deps = {
      fetchGraphQL: async (query, vars) => {
        if (query.includes("GetTeam")) {
          return { data: { teams_by_pk: { id: "team-1", settings: { partition: "org-a", old_key: "v" } } } };
        }
        if (query.includes("update_teams_by_pk")) {
          mutationCalls++;
          savedSettings = vars.settings;
          return { data: { update_teams_by_pk: { id: "team-1" } } };
        }
        return { data: {} };
      },
      isPortalAdmin: async () => true,
      invalidateAllUserCaches: () => {},
    };

    for (const payload of [
      { partition: "org-b" },
      { PARTITION: "org-b" },
      { Partition: null },
    ]) {
      const blocked = await updateTeamProperties(
        { "x-hasura-user-id": OWNER },
        { team_id: "team-1", properties: payload },
        {},
        deps
      );
      assert.equal(blocked.success, false);
    }
    assert.equal(mutationCalls, 0);

    const ok = await updateTeamProperties(
      { "x-hasura-user-id": OWNER },
      { team_id: "team-1", properties: { region: "eu" } },
      {},
      deps
    );
    assert.equal(ok.success, true);
    assert.deepEqual(savedSettings, { partition: "org-a", region: "eu" });
  });
});
