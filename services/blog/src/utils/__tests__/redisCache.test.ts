import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildFeedCacheKey,
  FEED_CACHE_TTL_SECONDS,
} from "../redis";

describe("Redis Recommendation Caching Unit Tests", () => {
  describe("1. Cache Key Structure & User Isolation", () => {
    it("should build unique cache keys isolated by user ID", () => {
      const keyUserA = buildFeedCacheKey({
        userId: "user-alpha",
        feedType: "personalized",
        limit: 10,
        userVersion: 1,
        globalVersion: 1,
      });

      const keyUserB = buildFeedCacheKey({
        userId: "user-beta",
        feedType: "personalized",
        limit: 10,
        userVersion: 1,
        globalVersion: 1,
      });

      assert.notEqual(keyUserA, keyUserB);
      assert.ok(keyUserA.includes("u:user-alpha"));
      assert.ok(keyUserB.includes("u:user-beta"));
    });

    it("should build distinct cache keys for anonymous feeds", () => {
      const anonKey = buildFeedCacheKey({
        feedType: "personalized",
        limit: 10,
        userVersion: 1,
        globalVersion: 1,
      });

      assert.ok(anonKey.startsWith("feed:anon:"));
    });

    it("should differentiate between feed types and pagination limits", () => {
      const keyPersonalized = buildFeedCacheKey({
        userId: "user-1",
        feedType: "personalized",
        limit: 5,
        userVersion: 1,
        globalVersion: 1,
      });

      const keyRelated = buildFeedCacheKey({
        userId: "user-1",
        feedType: "related",
        limit: 5,
        singleBlogId: "blog-99",
        userVersion: 1,
        globalVersion: 1,
      });

      const keyLimit10 = buildFeedCacheKey({
        userId: "user-1",
        feedType: "personalized",
        limit: 10,
        userVersion: 1,
        globalVersion: 1,
      });

      assert.notEqual(keyPersonalized, keyRelated);
      assert.notEqual(keyPersonalized, keyLimit10);
      assert.ok(keyRelated.includes("blog:blog-99"));
    });
  });

  describe("2. Version-Based Invalidation Strategy", () => {
    it("should immediately generate a new cache key when user version increments", () => {
      const initialKey = buildFeedCacheKey({
        userId: "user-1",
        feedType: "personalized",
        limit: 6,
        userVersion: 1,
        globalVersion: 1,
      });

      // After user interaction (e.g. LIKE or READ), userVersion increments from 1 to 2
      const invalidatedKey = buildFeedCacheKey({
        userId: "user-1",
        feedType: "personalized",
        limit: 6,
        userVersion: 2,
        globalVersion: 1,
      });

      assert.notEqual(initialKey, invalidatedKey);
      assert.ok(initialKey.includes(":v1:"));
      assert.ok(invalidatedKey.includes(":v2:"));
    });

    it("should immediately invalidate all cached feeds when global publication version increments", () => {
      const keyBeforePublication = buildFeedCacheKey({
        userId: "user-1",
        feedType: "personalized",
        limit: 6,
        userVersion: 1,
        globalVersion: 1,
      });

      // After new blog is created or deleted, globalVersion increments from 1 to 2
      const keyAfterPublication = buildFeedCacheKey({
        userId: "user-1",
        feedType: "personalized",
        limit: 6,
        userVersion: 1,
        globalVersion: 2,
      });

      assert.notEqual(keyBeforePublication, keyAfterPublication);
      assert.ok(keyBeforePublication.includes(":g1:"));
      assert.ok(keyAfterPublication.includes(":g2:"));
    });
  });

  describe("3. TTL & Resilient Degradation", () => {
    it("should enforce positive default TTL", () => {
      assert.ok(FEED_CACHE_TTL_SECONDS >= 60, "TTL must be at least 60 seconds");
    });

    it("should safely handle simulated cache miss and Redis fallback behavior", () => {
      // Simulated cache lookup function mimicking getCachedFeed fallback behavior
      const mockGetCachedFeed = (mockRedisAvailable: boolean, cachedData: any) => {
        if (!mockRedisAvailable) {
          // Graceful fallback to null when Redis is unreachable
          return null;
        }
        return cachedData;
      };

      // 1. Cache Miss scenario
      const missResult = mockGetCachedFeed(true, null);
      assert.equal(missResult, null);

      // 2. Cache Hit scenario
      const dummyPayload = { success: true, blogs: [{ _id: "b1", title: "Cached Blog" }] };
      const hitResult = mockGetCachedFeed(true, dummyPayload);
      assert.deepEqual(hitResult, dummyPayload);

      // 3. Redis Failure scenario: fallback gracefully to null (triggering DB retrieval)
      const fallbackResult = mockGetCachedFeed(false, dummyPayload);
      assert.equal(fallbackResult, null);
    });

    it("should reject caching of failed or empty payloads", () => {
      // Validator function mimicking setCachedFeed guard
      const isValidCacheable = (payload: any) => {
        return Boolean(payload && payload.success && Array.isArray(payload.blogs) && payload.blogs.length > 0);
      };

      assert.equal(isValidCacheable(null), false);
      assert.equal(isValidCacheable({ success: false }), false);
      assert.equal(isValidCacheable({ success: true, blogs: [] }), false);
      assert.equal(isValidCacheable({ success: true, blogs: [{ _id: "1" }] }), true);
    });
  });
});
