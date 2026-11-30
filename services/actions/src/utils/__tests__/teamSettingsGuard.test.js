import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  containsPartitionKey,
  mergeTeamPropertiesPreservingPartition,
  mergeTeamSettingsPreservingPartition,
} from "../teamSettingsGuard.js";

describe("teamSettingsGuard — immutable settings.partition enforcement", () => {
  it("detects partition key mutations case-insensitively and with surrounding whitespace", () => {
    assert.equal(containsPartitionKey({ partition: "org-b" }), true);
    assert.equal(containsPartitionKey({ PARTITION: "org-b" }), true);
    assert.equal(containsPartitionKey({ " Partition ": null }), true);
    assert.equal(containsPartitionKey({ default_models: { opt_out: [] } }), false);
    assert.equal(containsPartitionKey({}), false);
    assert.equal(containsPartitionKey(null), false);
    assert.equal(containsPartitionKey([]), false);
  });

  it("mergeTeamSettingsPreservingPartition preserves existing partition even if updates attempt to overwrite or delete it", () => {
    const current = { partition: "org-a", internal_tables: ["t1"], region: "eu" };
    const merged = mergeTeamSettingsPreservingPartition(current, {
      partition: "org-b",
      PARTITION: null,
      region: "us",
      internal_tables: null,
    });
    assert.deepEqual(merged, {
      partition: "org-a",
      region: "us",
    });
  });

  it("mergeTeamPropertiesPreservingPartition preserves existing partition when omitted from properties payload", () => {
    const current = { partition: "org-a", region: "eu", tier: "gold" };
    const merged = mergeTeamPropertiesPreservingPartition(current, {
      region: "us",
    });
    // `tier` omitted -> deleted; `partition` omitted -> MUST be preserved!
    assert.deepEqual(merged, {
      partition: "org-a",
      region: "us",
    });

    // Empty properties payload also preserves `partition`
    const emptyMerged = mergeTeamPropertiesPreservingPartition(current, {});
    assert.deepEqual(emptyMerged, { partition: "org-a" });

    // Explicit partition override/null in properties is ignored as defense-in-depth
    const evilMerged = mergeTeamPropertiesPreservingPartition(current, {
      partition: "org-b",
      PARTITION: null,
    });
    assert.deepEqual(evilMerged, { partition: "org-a" });
  });
});
