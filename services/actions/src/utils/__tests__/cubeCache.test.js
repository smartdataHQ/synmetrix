import { describe, it } from "node:test";
import assert from "node:assert/strict";

describe("cubeCache", () => {
  it("sends the admin secret cubejs requires on invalidate-cache", async () => {
    process.env.HASURA_GRAPHQL_ADMIN_SECRET = "s3cret";
    const calls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return { ok: true };
    };
    try {
      const { invalidateUserCache, invalidateAllUserCaches, invalidateRulesCache } =
        await import("../cubeCache.js");
      invalidateUserCache("u-1");
      invalidateAllUserCaches();
      invalidateRulesCache();
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(calls.length, 3);
    for (const { url, init } of calls) {
      assert.match(url, /\/api\/v1\/internal\/invalidate-cache$/);
      assert.equal(init.headers["x-hasura-admin-secret"], "s3cret");
    }
  });

  it("broadcasts invalidations over Redis Pub/Sub channel synmetrix:cache-invalidate and degrades gracefully on publish failure", async () => {
    process.env.HASURA_GRAPHQL_ADMIN_SECRET = "s3cret";
    const published = [];
    const fetchCalls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, init });
      return { ok: true };
    };
    const {
      CACHE_INVALIDATE_CHANNEL,
      invalidateUserCache,
      invalidateAllUserCaches,
      invalidateRulesCache,
      setCacheInvalidationPublisher,
    } = await import("../cubeCache.js");

    try {
      setCacheInvalidationPublisher({
        publish: async (channel, message) => {
          published.push({ channel, payload: JSON.parse(message) });
        },
      });

      invalidateUserCache("u-42");
      invalidateAllUserCaches();
      invalidateRulesCache();
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(CACHE_INVALIDATE_CHANNEL, "synmetrix:cache-invalidate");
      assert.deepEqual(published, [
        { channel: "synmetrix:cache-invalidate", payload: { type: "user", userId: "u-42" } },
        { channel: "synmetrix:cache-invalidate", payload: { type: "user", userId: null } },
        { channel: "synmetrix:cache-invalidate", payload: { type: "rules" } },
      ]);
      assert.equal(fetchCalls.length, 3);

      // Redis publish error must not throw or prevent HTTP POST fallback
      setCacheInvalidationPublisher({
        publish: async () => {
          throw new Error("Redis unavailable");
        },
      });
      invalidateUserCache("u-99");
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fetchCalls.length, 4);
    } finally {
      setCacheInvalidationPublisher(null);
      globalThis.fetch = originalFetch;
    }
  });
});
