import { redisUrlOptions } from "./redisOptions.js";

export const CACHE_INVALIDATE_CHANNEL = "synmetrix:cache-invalidate";

const CUBEJS_URL = process.env.CUBEJS_URL || "http://cubejs:4000";
const RETRY_BACKOFF_MS = 5000;

let customPublisher = null;
let defaultPublisher = null;
let defaultPublisherPromise = null;
let lastConnectFailureAt = 0;

// cubejs rejects /internal/invalidate-cache without the shared admin secret.
function getHeaders() {
  return {
    "Content-Type": "application/json",
    "x-hasura-admin-secret": process.env.HASURA_GRAPHQL_ADMIN_SECRET || "",
  };
}

/**
 * Inject a custom Redis-compatible publisher (`{ publish(channel, message) }`)
 * for tests, or pass `null` to restore environment-driven `ioredis` behavior.
 */
export function setCacheInvalidationPublisher(publisher) {
  customPublisher = publisher || null;
}

async function getOrCreatePublisher() {
  if (customPublisher) return customPublisher;
  const redisUrl = process.env.REDIS_URL || process.env.REDIS_ADDR || "";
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
        ...redisUrlOptions(redisUrl),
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

function publishToRedis(payload) {
  (async () => {
    const publisher = await getOrCreatePublisher();
    if (!publisher || typeof publisher.publish !== "function") return;
    await publisher.publish(CACHE_INVALIDATE_CHANNEL, JSON.stringify(payload));
  })().catch(() => {});
}

/**
 * Invalidate CubeJS caches after admin mutations.
 * Broadcasts via Redis Pub/Sub (for all replicas) and falls back to HTTP POST.
 * Fire-and-forget — never blocks the caller.
 */
export function invalidateUserCache(userId) {
  const payload = { type: "user", userId };
  publishToRedis(payload);
  fetch(`${CUBEJS_URL}/api/v1/internal/invalidate-cache`, {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(payload),
  }).catch(() => {});
}

export function invalidateAllUserCaches() {
  const payload = { type: "user" };
  publishToRedis({ type: "user", userId: null });
  fetch(`${CUBEJS_URL}/api/v1/internal/invalidate-cache`, {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(payload),
  }).catch(() => {});
}

export function invalidateRulesCache() {
  const payload = { type: "rules" };
  publishToRedis(payload);
  fetch(`${CUBEJS_URL}/api/v1/internal/invalidate-cache`, {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify(payload),
  }).catch(() => {});
}
