import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  calculateSemanticScore,
  calculateEngagementScore,
  calculateFreshnessScore,
  calculatePopularityScore,
  calculateFinalScore,
  rankCandidateBlogs,
} from "../multiFactorRanking";
import { getRankingConfig } from "../rankingConfig";

describe("Multi-Factor Personalized Ranking Unit Tests", () => {
  describe("1. Semantic Score Component", () => {
    it("should preserve valid similarity within [0, 1]", () => {
      assert.equal(calculateSemanticScore(0.85), 0.85);
      assert.equal(calculateSemanticScore(0.42), 0.42);
    });

    it("should clamp negative cosine similarity to 0", () => {
      assert.equal(calculateSemanticScore(-0.35), 0);
      assert.equal(calculateSemanticScore(-1.0), 0);
    });

    it("should clamp values greater than 1 to 1", () => {
      assert.equal(calculateSemanticScore(1.25), 1);
    });

    it("should return 0 for NaN, Infinity, and invalid types", () => {
      assert.equal(calculateSemanticScore(NaN), 0);
      assert.equal(calculateSemanticScore(Infinity), 0);
      assert.equal(calculateSemanticScore(-Infinity), 0);
      assert.equal(calculateSemanticScore(undefined as any), 0);
    });
  });

  describe("2. Engagement Score Component", () => {
    it("should return 0 when views and likes are both zero", () => {
      assert.equal(calculateEngagementScore(0, 0), 0);
      assert.equal(calculateEngagementScore(undefined, undefined), 0);
    });

    it("should return 0 when likes are zero regardless of high view count", () => {
      assert.equal(calculateEngagementScore(10000, 0), 0);
    });

    it("should produce a high score for healthy 10% engagement rate", () => {
      // 10 likes on 90 views: (10 / (90 + 10)) * 10 = 1.0
      const score = calculateEngagementScore(90, 10);
      assert.equal(score, 1.0);
    });

    it("should dampen small-sample anomaly (1 view, 1 like)", () => {
      // 1 view and 1 like is dampened by +10 smoothing: (1 / (1 + 10)) * 10 = 0.909...
      const score = calculateEngagementScore(1, 1);
      assert.ok(score < 1.0);
      assert.ok(score > 0.8);
    });

    it("should safely clamp to [0, 1] even with extreme like-to-view ratios", () => {
      const score = calculateEngagementScore(10, 500);
      assert.equal(score, 1.0);
    });

    it("should handle negative or NaN inputs safely", () => {
      assert.equal(calculateEngagementScore(-50, -10), 0);
      assert.equal(calculateEngagementScore(NaN, NaN), 0);
    });
  });

  describe("3. Freshness Score Component", () => {
    const NOW = 1700000000000; // Fixed timestamp reference
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;

    it("should return 1.0 for newly created content (age = 0)", () => {
      const score = calculateFreshnessScore(NOW, 14, NOW);
      assert.equal(score, 1.0);
    });

    it("should return ~0.50 at the 14-day half-life", () => {
      const fourteenDaysAgo = NOW - 14 * ONE_DAY_MS;
      const score = calculateFreshnessScore(fourteenDaysAgo, 14, NOW);
      assert.ok(Math.abs(score - 0.5) < 0.01);
    });

    it("should return ~0.25 at 28 days (two half-lives)", () => {
      const twentyEightDaysAgo = NOW - 28 * ONE_DAY_MS;
      const score = calculateFreshnessScore(twentyEightDaysAgo, 14, NOW);
      assert.ok(Math.abs(score - 0.25) < 0.01);
    });

    it("should handle future timestamps gracefully (clamped to 1.0)", () => {
      const futureDate = NOW + 5 * ONE_DAY_MS;
      const score = calculateFreshnessScore(futureDate, 14, NOW);
      assert.equal(score, 1.0);
    });

    it("should return 0 for missing or invalid dates without throwing", () => {
      assert.equal(calculateFreshnessScore(undefined), 0);
      assert.equal(calculateFreshnessScore("not-a-valid-date"), 0);
    });
  });

  describe("4. Popularity Score Component", () => {
    it("should return 0 when views and likes are zero", () => {
      assert.equal(calculatePopularityScore(0, 0), 0);
      assert.equal(calculatePopularityScore(undefined, undefined), 0);
    });

    it("should scale logarithmically with engagement volume", () => {
      const lowPopularity = calculatePopularityScore(50, 5, 10000);
      const highPopularity = calculatePopularityScore(5000, 500, 10000);

      assert.ok(lowPopularity > 0);
      assert.ok(highPopularity > lowPopularity);
      assert.ok(highPopularity <= 1.0);
    });

    it("should cap at 1.0 when raw volume reaches or exceeds maxLogBase", () => {
      const maxScore = calculatePopularityScore(15000, 2000, 10000);
      assert.equal(maxScore, 1.0);
    });

    it("should handle negative, NaN, and zero inputs safely", () => {
      assert.equal(calculatePopularityScore(-100, -50), 0);
      assert.equal(calculatePopularityScore(NaN, NaN), 0);
    });
  });

  describe("5. Final Composite Score and Ranking", () => {
    it("should compute exact weighted score with default weights (0.45, 0.25, 0.20, 0.10)", () => {
      const components = {
        semanticScore: 0.8,    // 0.45 * 0.8  = 0.36
        engagementScore: 0.6,  // 0.25 * 0.6  = 0.15
        freshnessScore: 0.5,   // 0.20 * 0.5  = 0.10
        popularityScore: 0.4,  // 0.10 * 0.4  = 0.04
      };
      // Expected = 0.36 + 0.15 + 0.10 + 0.04 = 0.65
      const finalScore = calculateFinalScore(components);
      assert.equal(finalScore, 0.65);
    });

    it("should support custom weight overrides", () => {
      const components = {
        semanticScore: 1.0,
        engagementScore: 0.0,
        freshnessScore: 0.0,
        popularityScore: 0.0,
      };
      const finalScore = calculateFinalScore(components, {
        semantic: 1.0,
        engagement: 0,
        freshness: 0,
        popularity: 0,
      });
      assert.equal(finalScore, 1.0);
    });

    it("should correctly rank multiple candidates by composite final score", () => {
      const now = Date.now();
      const candidates = [
        {
          blog: {
            _id: "blog-stale-high-sem",
            title: "Stale High Semantic Blog",
            views: 10,
            likesCount: 0,
            createdAt: new Date(now - 60 * 24 * 60 * 60 * 1000), // 60 days old
          },
          semanticSimilarity: 0.90, // High semantic, but 0 engagement and very stale
        },
        {
          blog: {
            _id: "blog-fresh-balanced",
            title: "Fresh High-Engagement Blog",
            views: 200,
            likesCount: 25,
            createdAt: new Date(now - 1 * 24 * 60 * 60 * 1000), // 1 day old
          },
          semanticSimilarity: 0.82, // Good semantic, high engagement, super fresh
        },
      ];

      const ranked = rankCandidateBlogs(candidates, { nowMs: now });

      assert.equal(ranked.length, 2);
      // The fresh, engaging blog should beat the stale zero-engagement blog despite lower raw semantic similarity
      assert.equal(ranked[0]._id, "blog-fresh-balanced");
      assert.ok(ranked[0].finalScore > ranked[1].finalScore);

      // Verify all component scores are attached
      for (const blog of ranked) {
        assert.ok("semanticScore" in blog);
        assert.ok("engagementScore" in blog);
        assert.ok("freshnessScore" in blog);
        assert.ok("popularityScore" in blog);
        assert.ok("finalScore" in blog);
        assert.ok(blog.finalScore >= 0 && blog.finalScore <= 1);
      }
    });

    it("should verify ranking configuration loads default weights if env is empty", () => {
      const config = getRankingConfig();
      assert.equal(config.weights.semantic, 0.45);
      assert.equal(config.weights.engagement, 0.25);
      assert.equal(config.weights.freshness, 0.20);
      assert.equal(config.weights.popularity, 0.10);
      assert.equal(config.halfLifeDays, 14);
      assert.equal(config.minCandidatePoolSize, 40);
    });
  });
});
