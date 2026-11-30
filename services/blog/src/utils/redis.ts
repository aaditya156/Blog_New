import Redis from "ioredis";

let redisClient: Redis | null = null;
let isConnected = false;

const DEFAULT_REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
export const FEED_CACHE_TTL_SECONDS = parseInt(
  process.env.FEED_CACHE_TTL_SECONDS || "300",
  10
); // 5 minutes default

/**
 * Initializes and returns a singleton Redis client with resilient connection options.
 */
export const getRedisClient = (): Redis => {
  if (redisClient) {
    return redisClient;
  }

  try {
    redisClient = new Redis(DEFAULT_REDIS_URL, {
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      enableOfflineQueue: false, // Prevents request queuing when Redis is down
      retryStrategy(times) {
        if (times > 5) {
          console.warn("[Redis] Exceeded retry threshold. Backing off...");
          return 5000;
        }
        return Math.min(times * 500, 2000);
      },
    });

    redisClient.on("connect", () => {
      isConnected = true;
      console.log(`[Redis] Connected successfully to ${DEFAULT_REDIS_URL}`);
    });

    redisClient.on("ready", () => {
      isConnected = true;
    });

    redisClient.on("error", (err) => {
      isConnected = false;
      console.warn(`[Redis Connection Warning]: ${err.message}`);
    });

    redisClient.on("close", () => {
      isConnected = false;
    });
  } catch (err: any) {
    console.error("[Redis Initialization Error]:", err?.message);
  }

  return redisClient!;
};

/**
 * Checks whether Redis is connected and responsive.
 */
export const isRedisHealthy = async (): Promise<boolean> => {
  try {
    const client = getRedisClient();
    if (!client || client.status !== "ready") return false;
    const pong = await client.ping();
    return pong === "PONG";
  } catch {
    return false;
  }
};

/**
 * Scalable Versioning & Cache Invalidation:
 * Instead of running O(N) blocking KEYS operations in Redis, we track:
 * 1. user:version:{userId} - incremented on user interactions (LIKE, READ, UNLIKE)
 * 2. global:feed:version   - incremented on global content lifecycle (CREATED, DELETED)
 *
 * Old cache keys naturally expire via their TTL without manual keys-scanning!
 */
export const getUserFeedVersion = async (userId: string): Promise<number> => {
  try {
    const client = getRedisClient();
    if (!client || client.status !== "ready") return 1;
    const version = await client.get(`user:version:${userId}`);
    return version ? parseInt(version, 10) : 1;
  } catch {
    return 1;
  }
};

export const bumpUserFeedVersion = async (userId: string): Promise<number> => {
  try {
    const client = getRedisClient();
    if (!client || client.status !== "ready") return 1;
    const newVersion = await client.incr(`user:version:${userId}`);
    // Keep version key alive for 30 days
    await client.expire(`user:version:${userId}`, 60 * 60 * 24 * 30);
    console.log(`[Cache INVALIDATE] Bumped feed version for user ${userId} to v${newVersion}`);
    return newVersion;
  } catch (err: any) {
    console.warn(`[Cache Warning] Failed to bump user feed version: ${err.message}`);
    return 1;
  }
};

export const getGlobalFeedVersion = async (): Promise<number> => {
  try {
    const client = getRedisClient();
    if (!client || client.status !== "ready") return 1;
    const version = await client.get("global:feed:version");
    return version ? parseInt(version, 10) : 1;
  } catch {
    return 1;
  }
};

export const bumpGlobalFeedVersion = async (): Promise<number> => {
  try {
    const client = getRedisClient();
    if (!client || client.status !== "ready") return 1;
    const newVersion = await client.incr("global:feed:version");
    console.log(`[Cache INVALIDATE] Bumped global feed version to g${newVersion}`);
    return newVersion;
  } catch (err: any) {
    console.warn(`[Cache Warning] Failed to bump global feed version: ${err.message}`);
    return 1;
  }
};

/**
 * Builds isolated, version-controlled cache keys for personalized feeds.
 */
export const buildFeedCacheKey = (params: {
  userId?: string;
  feedType: string;
  limit: number;
  singleBlogId?: string;
  userVersion: number;
  globalVersion: number;
  hashParam?: string;
}): string => {
  const userPart = params.userId ? `u:${params.userId}:v${params.userVersion}` : "anon";
  const blogPart = params.singleBlogId ? `:blog:${params.singleBlogId}` : "";
  const hashPart = params.hashParam ? `:p:${params.hashParam}` : "";
  return `feed:${userPart}:g${params.globalVersion}:${params.feedType}:l:${params.limit}${blogPart}${hashPart}`;
};

/**
 * Retrieves a cached feed payload.
 */
export const getCachedFeed = async <T>(cacheKey: string): Promise<T | null> => {
  const startTime = Date.now();
  try {
    const client = getRedisClient();
    if (!client || client.status !== "ready") return null;

    const data = await client.get(cacheKey);
    const latency = Date.now() - startTime;

    if (data) {
      console.log(`[Cache HIT] key="${cacheKey}" latency=${latency}ms`);
      return JSON.parse(data) as T;
    } else {
      console.log(`[Cache MISS] key="${cacheKey}" latency=${latency}ms`);
      return null;
    }
  } catch (err: any) {
    console.warn(`[Cache Read Warning] Key="${cacheKey}": ${err.message}`);
    return null;
  }
};

/**
 * Stores a feed response in Redis with TTL.
 * Avoids caching empty or failed responses.
 */
export const setCachedFeed = async (
  cacheKey: string,
  payload: any,
  ttlSeconds: number = FEED_CACHE_TTL_SECONDS
): Promise<boolean> => {
  try {
    if (!payload || !payload.success || !Array.isArray(payload.blogs) || payload.blogs.length === 0) {
      return false; // Do not cache empty or failed payloads
    }

    const client = getRedisClient();
    if (!client || client.status !== "ready") return false;

    await client.setex(cacheKey, ttlSeconds, JSON.stringify(payload));
    return true;
  } catch (err: any) {
    console.warn(`[Cache Write Warning] Key="${cacheKey}": ${err.message}`);
    return false;
  }
};
