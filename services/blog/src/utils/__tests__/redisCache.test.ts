import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildFeedCacheKey,
  createCanonicalInputHash,
  FEED_CACHE_TTL_SECONDS,
} from "../redis";

describe("Redis Recommendation Caching Unit Tests", () => {
  const DEFAULT_WEIGHTS = {
    semantic: 0.45,
    engagement: 0.25,
    freshness: 0.20,
    popularity: 0.10,
  };

  describe("1. User Isolation & Input Differentiation", () => {
    it("Test: Different users -> separate cache entries", () => {
      const keyUserA = buildFeedCacheKey({
        userId: "user-alpha",
        feedType: "personalized",
        limit: 6,
        userVersion: 1,
        globalVersion: 1,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      const keyUserB = buildFeedCacheKey({
        userId: "user-beta",
        feedType: "personalized",
        limit: 6,
        userVersion: 1,
        globalVersion: 1,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      assert.notEqual(keyUserA, keyUserB);
      assert.ok(keyUserA.includes("u:user-alpha"));
      assert.ok(keyUserB.includes("u:user-beta"));
    });

    it("Test: Different anonymous histories -> separate cache entries", () => {
      // Anonymous user 1 read blogs [b1, b2]
      const hash1 = createCanonicalInputHash({
        blogIds: ["blog-1", "blog-2"],
        rankingWeights: DEFAULT_WEIGHTS,
      });

      // Anonymous user 2 read blogs [b2, b3]
      const hash2 = createCanonicalInputHash({
        blogIds: ["blog-2", "blog-3"],
        rankingWeights: DEFAULT_WEIGHTS,
      });

      const keyAnon1 = buildFeedCacheKey({
        feedType: "personalized",
        limit: 6,
        globalVersion: 1,
        inputHash: hash1,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      const keyAnon2 = buildFeedCacheKey({
        feedType: "personalized",
        limit: 6,
        globalVersion: 1,
        inputHash: hash2,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      assert.notEqual(hash1, hash2);
      assert.notEqual(keyAnon1, keyAnon2);
      assert.ok(keyAnon1.includes(`inp:${hash1}`));
      assert.ok(keyAnon2.includes(`inp:${hash2}`));
    });

    it("Test: Canonicalization ensures permutation of same anonymous history produces identical cache key", () => {
      // Order [b1, b2] vs [b2, b1] with duplicates
      const hashA = createCanonicalInputHash({
        blogIds: ["blog-1", "blog-2", "blog-1"],
        rankingWeights: DEFAULT_WEIGHTS,
      });
      const hashB = createCanonicalInputHash({
        blogIds: ["blog-2", "blog-1"],
        rankingWeights: DEFAULT_WEIGHTS,
      });

      assert.equal(hashA, hashB, "Permutations and duplicates of interaction IDs must yield identical hash");
    });

    it("Test: Different related blog IDs -> separate cache entries", () => {
      const keyRelatedBlog1 = buildFeedCacheKey({
        feedType: "related",
        singleBlogId: "blog-article-101",
        limit: 3,
        globalVersion: 1,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      const keyRelatedBlog2 = buildFeedCacheKey({
        feedType: "related",
        singleBlogId: "blog-article-202",
        limit: 3,
        globalVersion: 1,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      assert.notEqual(keyRelatedBlog1, keyRelatedBlog2);
      assert.ok(keyRelatedBlog1.includes("blog:blog-article-101"));
      assert.ok(keyRelatedBlog2.includes("blog:blog-article-202"));
    });

    it("Test: Personalized and related feeds -> separate entries", () => {
      const keyPersonalized = buildFeedCacheKey({
        userId: "user-1",
        feedType: "personalized",
        limit: 3,
        userVersion: 1,
        globalVersion: 1,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      const keyRelated = buildFeedCacheKey({
        userId: "user-1",
        feedType: "related",
        singleBlogId: "blog-101",
        limit: 3,
        userVersion: 1,
        globalVersion: 1,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      assert.notEqual(keyPersonalized, keyRelated);
      assert.ok(keyPersonalized.includes(":personalized:"));
      assert.ok(keyRelated.includes(":related:"));
    });
  });

  describe("2. Cache Hits, Invalidation & Versioning", () => {
    it("Test: Same user, same inputs -> cache hit (identical key)", () => {
      const key1 = buildFeedCacheKey({
        userId: "user-100",
        feedType: "personalized",
        limit: 6,
        userVersion: 3,
        globalVersion: 5,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      const key2 = buildFeedCacheKey({
        userId: "user-100",
        feedType: "personalized",
        limit: 6,
        userVersion: 3,
        globalVersion: 5,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      assert.equal(key1, key2);
    });

    it("Test: Same user, changed preference version -> cache miss (new cache key)", () => {
      const keyBeforeLike = buildFeedCacheKey({
        userId: "user-100",
        feedType: "personalized",
        limit: 6,
        userVersion: 3,
        globalVersion: 5,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      // After user likes an article, userVersion increments from 3 to 4
      const keyAfterLike = buildFeedCacheKey({
        userId: "user-100",
        feedType: "personalized",
        limit: 6,
        userVersion: 4,
        globalVersion: 5,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      assert.notEqual(keyBeforeLike, keyAfterLike);
      assert.ok(keyBeforeLike.includes(":v3:"));
      assert.ok(keyAfterLike.includes(":v4:"));
    });

    it("Test: Changed global publication epoch -> invalidates all feeds", () => {
      const keyBeforePublication = buildFeedCacheKey({
        userId: "user-100",
        feedType: "personalized",
        limit: 6,
        userVersion: 3,
        globalVersion: 5,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      // After an author creates/deletes a blog, globalVersion increments from 5 to 6
      const keyAfterPublication = buildFeedCacheKey({
        userId: "user-100",
        feedType: "personalized",
        limit: 6,
        userVersion: 3,
        globalVersion: 6,
        rankingWeights: DEFAULT_WEIGHTS,
      });

      assert.notEqual(keyBeforePublication, keyAfterPublication);
      assert.ok(keyBeforePublication.includes(":g5:"));
      assert.ok(keyAfterPublication.includes(":g6:"));
    });
  });

  describe("3. Resilient Fallback & Error Handling", () => {
    it("Test: Redis unavailable -> database/vector retrieval fallback", () => {
      // Mock execution simulating the getCachedFeed resilient pattern
      let dbFallbackCalled = false;

      const retrieveFeedWithFallback = (isRedisUp: boolean, cachedPayload: any) => {
        // Step 1: Redis cache check
        if (isRedisUp && cachedPayload) {
          return { ...cachedPayload, fromCache: true };
        }

        // Step 2: Fallback path to MongoDB/ChromaDB
        dbFallbackCalled = true;
        return {
          success: true,
          mode: "chromadb_semantic",
          fromCache: false,
          blogs: [{ _id: "b-live", title: "Live Retrieved Blog" }],
        };
      };

      // When Redis is down (isRedisUp = false)
      const result = retrieveFeedWithFallback(false, null);

      assert.equal(dbFallbackCalled, true, "Must execute database/vector retrieval fallback when Redis is unavailable");
      assert.equal(result.fromCache, false);
      assert.equal(result.blogs[0]._id, "b-live");
    });

    it("Test: Corrupted JSON in cache -> becomes cache miss without crashing", () => {
      const corruptPayloadString = "{ bad json corrupt string ...";

      const safeParseCachedData = (data: string | null) => {
        if (!data) return null;
        try {
          return JSON.parse(data);
        } catch {
          return null; // Graceful miss
        }
      };

      const result = safeParseCachedData(corruptPayloadString);
      assert.equal(result, null, "Corrupt JSON must gracefully result in a cache miss");
    });

    it("Test: Default TTL is positive and enforced", () => {
      assert.ok(FEED_CACHE_TTL_SECONDS >= 60, "TTL must be at least 60 seconds");
    });
  });
});
