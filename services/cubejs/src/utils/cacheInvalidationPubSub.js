import { randomUUID } from "node:crypto";

export const CACHE_INVALIDATE_CHANNEL = "synmetrix:cache-invalidate";

const INSTANCE_ID = randomUUID();
const RETRY_BACKOFF_MS = 5000;

let customPublisher = null;
let defaultPublisher = null;
let defaultPublisherPromise = null;
let lastConnectFailureAt = 0;
let activeSubscriber = null;

export function getCacheInvalidationInstanceId() {
  return INSTANCE_ID;
}

/**
 * Inject a custom Redis-compatible publisher (`{ publish(channel, message) }`)
 * for tests, or pass `null` to restore environment-driven `ioredis` behavior.
 */
export function setCacheInvalidationPublisher(publisher) {
  customPublisher = publisher || null;
}

function getRedisUrl() {
  return process.env.REDIS_URL || process.env.REDIS_ADDR || "";
}

async function getOrCreatePublisher() {
  if (customPublisher) return customPublisher;
  const redisUrl = getRedisUrl();
  if (!redisUrl) return null;
  if (defaultPublisher && defaultPublisher.status === "ready") {
    return defaultPublisher;
  }
  if (Date.now() - lastConnectFailureAt < RETRY_BACKOFF_MS) {
    return null;
  }
  if (!defaultPublisherPromise) {
    defaultPublisherPromise = (async () => {
      const { default: Redis } = await import("ioredis");
      const client = new Redis(redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        connectTimeout: 2000,
        retryStrategy: () => null,
      });
      client.on("error", () => {});
      client.on("end", () => {
        if (defaultPublisher === client) defaultPublisher = null;
      });
      client.on("close", () => {
        if (defaultPublisher === client) defaultPublisher = null;
      });
      try {
        await client.connect();
        defaultPublisher = client;
        return client;
      } catch {
        lastConnectFailureAt = Date.now();
        try {
          client.disconnect();
        } catch {
          // ignore
        }
        return null;
      }
    })()
      .catch(() => {
        lastConnectFailureAt = Date.now();
        return null;
      })
      .finally(() => {
        defaultPublisherPromise = null;
      });
  }
  return defaultPublisherPromise;
}

/**
 * Best-effort cross-replica cache invalidation broadcast over Redis Pub/Sub.
 * Never throws; silently becomes a no-op when Redis is unconfigured or unavailable.
 *
 * @param {{ type: string, userId?: string | null, sub?: string | null, origin?: string }} payload
 * @returns {Promise<boolean>} true when published, false otherwise
 */
export async function publishCacheInvalidation(payload) {
  if (!payload || typeof payload !== "object") return false;
  try {
    const publisher = await getOrCreatePublisher();
    if (!publisher || typeof publisher.publish !== "function") return false;
    const message = JSON.stringify({
      ...payload,
      origin: payload.origin || INSTANCE_ID,
    });
    await publisher.publish(CACHE_INVALIDATE_CHANNEL, message);
    return true;
  } catch {
    return false;
  }
}

/**
 * Apply an incoming cache invalidation pub/sub message locally without
 * re-broadcasting. Skips self-originated messages to prevent duplicate work.
 *
 * @param {string | object} rawMessage
 * @param {{
 *   invalidateUserCache?: (userId: string | null, opts?: { broadcast?: boolean }) => void,
 *   invalidateWorkosSubCache?: (sub: string | null, opts?: { broadcast?: boolean }) => void,
 *   invalidateRulesCache?: () => void,
 *   mintedTokenCache?: {
 *     invalidate?: (userId: string, opts?: { broadcast?: boolean }) => void,
 *     invalidateAll?: (opts?: { broadcast?: boolean }) => void,
 *   },
 * }} handlers
 * @param {{ instanceId?: string }} [opts]
 * @returns {boolean}
 */
export function applyCacheInvalidationMessage(
  rawMessage,
  handlers = {},
  { instanceId = INSTANCE_ID } = {},
) {
  let msg;
  if (typeof rawMessage === "string") {
    try {
      msg = JSON.parse(rawMessage);
    } catch {
      return false;
    }
  } else if (rawMessage && typeof rawMessage === "object") {
    msg = rawMessage;
  } else {
    return false;
  }

  if (!msg || typeof msg.type !== "string") return false;
  if (msg.origin && msg.origin === instanceId) return false;

  const { type, userId = null, sub = null } = msg;

  if (type === "user") {
    handlers.invalidateUserCache?.(userId || null, { broadcast: false });
    if (userId) {
      handlers.mintedTokenCache?.invalidate?.(userId, { broadcast: false });
    } else {
      handlers.mintedTokenCache?.invalidateAll?.({ broadcast: false });
    }
    return true;
  }

  if (type === "mintedToken") {
    if (userId) {
      handlers.mintedTokenCache?.invalidate?.(userId, { broadcast: false });
    } else {
      handlers.mintedTokenCache?.invalidateAll?.({ broadcast: false });
    }
    return true;
  }

  if (type === "workos") {
    handlers.invalidateWorkosSubCache?.(sub || null, { broadcast: false });
    return true;
  }

  if (type === "rules") {
    handlers.invalidateRulesCache?.();
    return true;
  }

  if (type === "all") {
    handlers.invalidateUserCache?.(null, { broadcast: false });
    handlers.invalidateWorkosSubCache?.(null, { broadcast: false });
    handlers.invalidateRulesCache?.();
    handlers.mintedTokenCache?.invalidateAll?.({ broadcast: false });
    return true;
  }

  return false;
}

/**
 * Subscribe to `synmetrix:cache-invalidate` on a dedicated Redis connection
 * so cache evictions from other replicas or the Actions service propagate
 * across all CubeJS pods.
 *
 * Gracefully returns a no-op cleanup function when Redis is not configured
 * or cannot be reached.
 */
export async function startCacheInvalidationSubscriber(
  handlers,
  { subscriber = null, instanceId = INSTANCE_ID } = {},
) {
  let sub = subscriber;
  let ownsClient = false;

  if (!sub) {
    const redisUrl = getRedisUrl();
    if (!redisUrl) return async () => {};
    try {
      const { default: Redis } = await import("ioredis");
      sub = new Redis(redisUrl, {
        retryStrategy: (times) => Math.min(times * 500, 10_000),
      });
      sub.on("error", (error) => {
        if (error?.code === "ECONNREFUSED" || error?.code === "EAI_AGAIN") {
          return;
        }
        console.error("[cacheInvalidationPubSub] Redis subscriber error:", error);
      });
      ownsClient = true;
    } catch {
      return async () => {};
    }
  }

  const onMessage = (channel, message) => {
    if (channel !== CACHE_INVALIDATE_CHANNEL) return;
    applyCacheInvalidationMessage(message, handlers, { instanceId });
  };

  sub.on("message", onMessage);

  try {
    await sub.subscribe(CACHE_INVALIDATE_CHANNEL);
  } catch {
    // Best-effort: subscriber remains resilient if Redis comes back later
  }

  if (ownsClient) {
    activeSubscriber = sub;
  }

  return async () => {
    try {
      sub.off?.("message", onMessage);
      sub.removeListener?.("message", onMessage);
      await sub.unsubscribe?.(CACHE_INVALIDATE_CHANNEL);
    } catch {
      // ignore
    }
    if (ownsClient) {
      if (activeSubscriber === sub) activeSubscriber = null;
      try {
        sub.disconnect();
      } catch {
        // ignore
      }
    }
  };
}

/**
 * Close any Redis pub/sub connections opened by this module (used during
 * graceful server shutdown).
 */
export async function closeCacheInvalidationPubSub() {
  const pub = defaultPublisher;
  const sub = activeSubscriber;
  defaultPublisher = null;
  defaultPublisherPromise = null;
  activeSubscriber = null;
  lastConnectFailureAt = 0;

  for (const client of [pub, sub]) {
    if (!client) continue;
    try {
      client.disconnect();
    } catch {
      // ignore
    }
  }
}
