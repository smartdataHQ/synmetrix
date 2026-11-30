import apiError from "../utils/apiError.js";
import { invalidateAllUserCaches } from "../utils/cubeCache.js";
import { fetchGraphQL } from "../utils/graphql.js";
import { isPortalAdmin } from "../utils/portalAdmin.js";
import {
  containsPartitionKey,
  mergeTeamPropertiesPreservingPartition,
} from "../utils/teamSettingsGuard.js";

const getTeamQuery = `
  query GetTeam($team_id: uuid!) {
    teams_by_pk(id: $team_id) {
      id
      settings
    }
  }
`;

const updateTeamMutation = `
  mutation UpdateTeamSettings($team_id: uuid!, $settings: jsonb!) {
    update_teams_by_pk(pk_columns: { id: $team_id }, _set: { settings: $settings }) {
      id
    }
  }
`;

export default async (session, input, _headers, deps = {}) => {
  const {
    fetchGraphQL: gql = fetchGraphQL,
    isPortalAdmin: checkPortalAdmin = isPortalAdmin,
    invalidateAllUserCaches: invalidateCaches = invalidateAllUserCaches,
  } = deps;
  const userId = session?.["x-hasura-user-id"];

  try {
    const admin = await checkPortalAdmin(userId);
    if (!admin) {
      return { success: false };
    }

    const { team_id, properties } = input || {};
    if (
      !team_id ||
      !properties ||
      typeof properties !== "object" ||
      Array.isArray(properties)
    ) {
      return { success: false };
    }

    // `settings.partition` is immutable after provisioning — reject any attempt
    // to set, modify, or delete it (case-insensitive).
    if (containsPartitionKey(properties)) {
      return { success: false };
    }

    // Fetch current settings
    const teamRes = await gql(getTeamQuery, { team_id });
    const currentSettings = teamRes?.data?.teams_by_pk?.settings || {};

    // Merge properties: null/omitted keys are removed EXCEPT `partition`,
    // which is immutable after provisioning and always preserved.
    const merged = mergeTeamPropertiesPreservingPartition(
      currentSettings,
      properties
    );

    await gql(updateTeamMutation, {
      team_id,
      settings: merged,
    });

    // Bust CubeJS user cache — team settings changed, affects all members
    invalidateCaches();

    return { success: true };
  } catch (err) {
    return apiError(err);
  }
};
