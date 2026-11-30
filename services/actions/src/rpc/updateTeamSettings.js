import apiError from "../utils/apiError.js";
import { invalidateAllUserCaches } from "../utils/cubeCache.js";
import { fetchGraphQL } from "../utils/graphql.js";
import { isPortalAdmin } from "../utils/portalAdmin.js";
import {
  containsPartitionKey,
  mergeTeamSettingsPreservingPartition,
} from "../utils/teamSettingsGuard.js";

const getTeamQuery = `
  query GetTeamSettings($team_id: uuid!) {
    teams_by_pk(id: $team_id) {
      settings
    }
  }
`;

const updateTeamSettingsMutation = `
  mutation ($team_id: uuid!, $settings: jsonb!) {
    update_teams_by_pk(pk_columns: {id: $team_id}, _set: {settings: $settings}) {
      id
      settings
    }
  }
`;

const memberRoleQuery = `
  query ($userId: uuid!, $teamId: uuid!) {
    members(where: {user_id: {_eq: $userId}, team_id: {_eq: $teamId}}) {
      member_roles {
        team_role
      }
    }
  }
`;

const protectedKeysQuery = `
  query {
    query_rewrite_rules(where: { property_source: { _eq: "team" } }) {
      property_key
    }
  }
`;

export default async (session, input, headers, deps = {}) => {
  const {
    fetchGraphQL: gql = fetchGraphQL,
    isPortalAdmin: checkPortalAdmin = isPortalAdmin,
    invalidateAllUserCaches: invalidateCaches = invalidateAllUserCaches,
  } = deps;
  const { team_id: teamId, settings } = input || {};
  const userId = session?.["x-hasura-user-id"];

  if (!teamId || !settings || typeof settings !== "object" || Array.isArray(settings)) {
    return {
      code: "invalid_input",
      message: "team_id and settings are required",
    };
  }

  // `settings.partition` is immutable after provisioning — reject any attempt
  // to set, modify, or delete it (case-insensitive) regardless of role.
  if (containsPartitionKey(settings)) {
    return {
      code: "forbidden",
      message: "Team partition is immutable after provisioning",
    };
  }

  const sanitizedSettings = { ...settings };

  try {
    // Check if caller is portal admin (alternative authorization path)
    const admin = await checkPortalAdmin(userId);

    if (!admin) {
      // Verify caller is team owner
      const roleRes = await gql(
        memberRoleQuery,
        { userId, teamId },
        headers?.authorization
      );

      const memberRoles = roleRes?.data?.members?.[0]?.member_roles || [];
      const isOwner = memberRoles.some((r) => r.team_role === "owner");

      if (!isOwner) {
        return {
          code: "forbidden",
          message: "Only team owners or portal admins can update team settings",
        };
      }

      // Strip access-control keys from owner's payload to prevent overwriting
      // security properties
      const protectedRes = await gql(protectedKeysQuery);
      const protectedKeys = new Set(
        (protectedRes?.data?.query_rewrite_rules || [])
          .map((r) => String(r.property_key || "").trim().toLowerCase())
          .filter(Boolean)
      );

      if (protectedKeys.size > 0) {
        for (const key of Object.keys(sanitizedSettings)) {
          if (protectedKeys.has(key.trim().toLowerCase())) {
            delete sanitizedSettings[key];
          }
        }
      }
    }

    // Validate settings shape
    if (
      sanitizedSettings.internal_tables !== undefined &&
      !Array.isArray(sanitizedSettings.internal_tables)
    ) {
      return {
        code: "invalid_input",
        message: "internal_tables must be an array of strings",
      };
    }

    // Read current settings and merge to avoid overwriting existing keys
    const currentRes = await gql(getTeamQuery, { team_id: teamId });
    const currentSettings = currentRes?.data?.teams_by_pk?.settings || {};
    const merged = mergeTeamSettingsPreservingPartition(
      currentSettings,
      sanitizedSettings
    );

    // Update team settings via the admin path: authorization (owner or
    // portal admin) and protected-key stripping happened above — the `user`
    // Hasura role deliberately has no update permission on the settings
    // column, so forwarding the caller's token can never succeed.
    const res = await gql(updateTeamSettingsMutation, {
      team_id: teamId,
      settings: merged,
    });

    if (res?.data?.update_teams_by_pk) {
      invalidateCaches();
      return {
        code: "ok",
        message: "Team settings updated successfully",
      };
    }

    return {
      code: "update_failed",
      message: "Failed to update team settings",
    };
  } catch (err) {
    return apiError(err);
  }
};
