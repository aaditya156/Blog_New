import Redis from "ioredis";
import crypto from "crypto";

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
 * Tracks user interaction versions and global publication epochs.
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
    // Retain version counter key for 30 days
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
 * Produces a stable SHA-256 fingerprint from canonicalized recommendation inputs:
 * 1. Deduplicates interaction blog IDs and sorts them deterministically.
 * 2. Formats vectors with fixed precision to avoid floating-point jitter.
 * 3. Incorporates ranking weights so weight configuration changes safely miss old caches.
 */
export function createCanonicalInputHash(params: {
  blogIds?: string[];
  clientVector?: number[];
  rankingWeights?: { semantic: number; engagement: number; freshness: number; popularity: number };
}): string {
  const parts: string[] = [];

  // Canonicalize blog IDs: deduplicate and sort
  if (params.blogIds && Array.isArray(params.blogIds) && params.blogIds.length > 0) {
    const uniqueSorted = Array.from(new Set(params.blogIds.map((s) => String(s).trim()))).filter(Boolean).sort();
    if (uniqueSorted.length > 0) {
      parts.push(`ids:${uniqueSorted.join(",")}`);
    }
  }

  // Canonicalize client vector if provided (rounded to 4 decimal places)
  if (params.clientVector && Array.isArray(params.clientVector) && params.clientVector.length === 384) {
    const formattedVec = params.clientVector.map((v) => Number(v.toFixed(4))).join(",");
    parts.push(`vec:${formattedVec}`);
  }

  // Incorporate ranking weights if available
  if (params.rankingWeights) {
    const w = params.rankingWeights;
    parts.push(`w:${w.semantic.toFixed(2)},${w.engagement.toFixed(2)},${w.freshness.toFixed(2)},${w.popularity.toFixed(2)}`);
  }

  if (parts.length === 0) {
    return "cold_start";
  }

  const rawInput = parts.join("|");
  return crypto.createHash("sha256").update(rawInput).digest("hex").substring(0, 16);
}

/**
 * Builds isolated, version-controlled cache keys for all recommendation scenarios.
 */
export const buildFeedCacheKey = (params: {
  userId?: string;
  feedType: "personalized" | "related";
  limit: number;
  singleBlogId?: string;
  userVersion?: number;
  globalVersion: number;
  inputHash?: string;
  rankingWeights?: { semantic: number; engagement: number; freshness: number; popularity: number };
}): string => {
  const weightsHash = params.rankingWeights
    ? `w:${params.rankingWeights.semantic.toFixed(2)}_${params.rankingWeights.engagement.toFixed(2)}_${params.rankingWeights.freshness.toFixed(2)}_${params.rankingWeights.popularity.toFixed(2)}`
    : "w:def";

  // Case 1: Related Articles (Isolated by target blog ID and global version)
  if (params.feedType === "related" && params.singleBlogId) {
    return `feed:related:blog:${params.singleBlogId}:g${params.globalVersion}:l:${params.limit}:${weightsHash}`;
  }

  // Case 2: Authenticated Personalized Feed (Isolated by userId, userVersion, and globalVersion)
  if (params.userId) {
    const uVer = params.userVersion ?? 1;
    return `feed:u:${params.userId}:v${uVer}:g${params.globalVersion}:personalized:l:${params.limit}:${weightsHash}`;
  }

  // Case 3: Anonymous Feed (Isolated by canonical input hash and globalVersion)
  const inHash = params.inputHash || "cold_start";
  return `feed:anon:g${params.globalVersion}:personalized:l:${params.limit}:inp:${inHash}:${weightsHash}`;
};

/**
 * Retrieves a cached feed payload.
 * Safely handles corrupted JSON and logs cache events.
 */
export const getCachedFeed = async <T>(cacheKey: string): Promise<T | null> => {
  const startTime = Date.now();
  try {
    const client = getRedisClient();
    if (!client || client.status !== "ready") return null;

    const data = await client.get(cacheKey);
    const latency = Date.now() - startTime;

    if (!data) {
      console.log(`[Cache MISS] key="${cacheKey}" latency=${latency}ms`);
      return null;
    }

    try {
      const parsed = JSON.parse(data) as T;
      console.log(`[Cache HIT] key="${cacheKey}" latency=${latency}ms`);
      return parsed;
    } catch (parseError: any) {
      console.warn(`[Cache Corrupt Warning] JSON parse failure for key="${cacheKey}": ${parseError.message}`);
      // Remove corrupted cache entry asynchronously and treat as a cache miss
      client.del(cacheKey).catch(() => {});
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
      return false; // Never cache failed or empty payloads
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

export const closeRedisClient = async (): Promise<void> => {
  if (!redisClient) return;
  try {
    await redisClient.quit();
  } catch {
    redisClient.disconnect();
  } finally {
    redisClient = null;
    isConnected = false;
  }
};
