import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import Redis from "ioredis";

import { redisUrlOptions } from "../redisOptions.js";

describe("redisUrlOptions", () => {
  it("passes the URL's username as the ioredis option", () => {
    assert.deepEqual(
      redisUrlOptions("redis://synmetrix:pw@valkey-client.keydb.svc:6379"),
      { username: "synmetrix" },
    );
  });

  it("adds nothing for a URL without a username", () => {
    assert.deepEqual(redisUrlOptions("redis://keydb-ha-keydb.keydb.svc:6379"), {});
    assert.deepEqual(redisUrlOptions("redis://:pw@host:6379"), {});
  });

  it("keeps a username with malformed percent-encoding instead of dropping it", () => {
    assert.deepEqual(redisUrlOptions("redis://syn%zz:pw@host:6379"), {
      username: "syn%zz",
    });
  });

  it("adds nothing for a value that is not a URL", () => {
    assert.deepEqual(redisUrlOptions("host:6379"), {});
  });
});

// Real Valkey with an ACL user (fraios spec 311): set VALKEY_TEST_ADMIN_URL to a
// disposable local server whose URL may create users and whose `default` user has
// no password (as before spec 311's gate), e.g. redis://127.0.0.1:16379.
const adminUrl = process.env.VALKEY_TEST_ADMIN_URL;

describe("ioredis with an ACL user in the URL", { skip: !adminUrl }, () => {
  const whoami = async (client) => {
    try {
      return await client.call("ACL", "WHOAMI");
    } finally {
      client.disconnect();
    }
  };

  it("runs as the URL's user only with redisUrlOptions", async () => {
    const admin = new Redis(adminUrl);
    const name = `synmetrix-test-${randomBytes(4).toString("hex")}`;
    const password = randomBytes(32).toString("hex");
    await admin.call("ACL", "SETUSER", name, "on", `>${password}`, "~*", "&*", "+@all");
    try {
      const at = new URL(adminUrl);
      const url = `${at.protocol}//${name}:${password}@${at.host}`;
      assert.equal(await whoami(new Redis(url, redisUrlOptions(url))), name);
      // Without it, ioredis 4 drops the username: AUTH <password> alone,
      // accepted by a `default` that has no password.
      assert.equal(await whoami(new Redis(url)), "default");
    } finally {
      await admin.call("ACL", "DELUSER", name);
      admin.disconnect();
    }
  });
});
