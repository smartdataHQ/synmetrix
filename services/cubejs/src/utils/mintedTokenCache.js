import { publishCacheInvalidation } from "./cacheInvalidationPubSub.js";

const MAX_SIZE = 1000;
const BUFFER_SECONDS = 60;

const cache = new Map();

/**
 * Per-userId cache for minted HS256 Hasura JWTs.
 * Returns cached token if exp - now > 60s, otherwise null.
 */
export const mintedTokenCache = {
  /**
   * Get a cached token for the given userId.
   * @param {string} userId
   * @returns {string|null} Cached JWT or null if miss/expired
   */
  get(userId) {
    const entry = cache.get(userId);
    if (!entry) return null;

    const now = Math.floor(Date.now() / 1000);
    if (entry.exp - now <= BUFFER_SECONDS) {
      cache.delete(userId);
      return null;
    }

    return entry.token;
  },

  /**
   * Store a minted token in the cache.
   * @param {string} userId
   * @param {string} token - Minted JWT string
   * @param {number} exp - Expiration timestamp (Unix seconds)
   */
  set(userId, token, exp) {
    if (cache.size >= MAX_SIZE) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
    cache.set(userId, { token, exp });
  },

  /**
   * Invalidate a specific userId's cached token (both unscoped and any
   * partition-scoped cache entries for that user).
   * @param {string} userId
   * @param {{ broadcast?: boolean }} [opts]
   */
  invalidate(userId, opts = {}) {
    cache.delete(userId);
    const prefix = `${userId}::`;
    for (const key of cache.keys()) {
      if (typeof key === "string" && key.startsWith(prefix)) {
        cache.delete(key);
      }
    }
    if (opts.broadcast !== false) {
      void publishCacheInvalidation({ type: "mintedToken", userId });
    }
  },

  /**
   * Clear all cached tokens.
   * @param {{ broadcast?: boolean }} [opts]
   */
  invalidateAll(opts = {}) {
    cache.clear();
    if (opts.broadcast !== false) {
      void publishCacheInvalidation({ type: "mintedToken", userId: null });
    }
  },
};
