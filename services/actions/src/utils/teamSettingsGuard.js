/**
 * Shared immutability helpers for `teams.settings.partition`.
 *
 * Security invariant: `settings.partition` is written once at provisioning time
 * and MUST NOT be set, modified, or deleted by `update_team_settings` or
 * `update_team_properties` (for any role, including portal admins).
 */

export function isPartitionKey(key) {
  return typeof key === "string" && key.trim().toLowerCase() === "partition";
}

export function containsPartitionKey(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  return Object.keys(payload).some(isPartitionKey);
}

/**
 * Merge incremental `settings` updates into `currentSettings` (null deletes a
 * key), while unconditionally preserving any existing `partition` value.
 */
export function mergeTeamSettingsPreservingPartition(
  currentSettings = {},
  updates = {}
) {
  const base =
    currentSettings && typeof currentSettings === "object"
      ? currentSettings
      : {};
  const merged = { ...base };
  for (const [key, value] of Object.entries(updates || {})) {
    if (isPartitionKey(key)) continue;
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  if (Object.prototype.hasOwnProperty.call(base, "partition")) {
    merged.partition = base.partition;
  }
  return merged;
}

/**
 * Replace team property keys with `properties` (omitted or null keys are
 * deleted), while unconditionally preserving any existing `partition` value.
 */
export function mergeTeamPropertiesPreservingPartition(
  currentSettings = {},
  properties = {}
) {
  const base =
    currentSettings && typeof currentSettings === "object"
      ? currentSettings
      : {};
  const next =
    properties && typeof properties === "object" ? properties : {};
  const merged = { ...base };
  for (const key of Object.keys(base)) {
    if (isPartitionKey(key)) continue;
    if (!(key in next)) {
      delete merged[key];
    }
  }
  for (const [key, value] of Object.entries(next)) {
    if (isPartitionKey(key)) continue;
    if (value === null) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  if (Object.prototype.hasOwnProperty.call(base, "partition")) {
    merged.partition = base.partition;
  }
  return merged;
}
