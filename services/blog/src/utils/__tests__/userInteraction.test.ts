import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  calculateWeightedPreferenceVector,
  l2NormalizeVector,
  WEIGHT_LIKE,
  WEIGHT_READ,
  VECTOR_DIMENSION,
} from "../preferenceAggregation";
import { validateInteractionPayload } from "../interactionConsumer";

describe("User Interaction & Preference Vector Pipeline Unit Tests", () => {
  // Helper to create synthetic 384-dimensional unit vector
  function createSyntheticEmbedding(seed: number): number[] {
    const vec = new Array(VECTOR_DIMENSION).fill(0);
    // Fill first few dimensions with seed signal
    vec[0] = Math.cos(seed);
    vec[1] = Math.sin(seed);
    vec[2] = 0.5;
    return l2NormalizeVector(vec);
  }

  describe("1. Event Validation & Schema Enforcement", () => {
    it("should accept valid interaction payloads", () => {
      const validPayload = {
        eventId: "user1_blog1_LIKE_12345",
        userId: "user-123",
        blogId: "blog-456",
        interactionType: "LIKE",
        timestamp: new Date().toISOString(),
      };
      assert.equal(validateInteractionPayload(validPayload), true);
    });

    it("should reject payloads with missing or empty userId", () => {
      assert.equal(
        validateInteractionPayload({
          blogId: "blog-1",
          interactionType: "READ",
        }),
        false
      );
      assert.equal(
        validateInteractionPayload({
          userId: "   ",
          blogId: "blog-1",
          interactionType: "READ",
        }),
        false
      );
    });

    it("should reject payloads with missing or invalid blogId", () => {
      assert.equal(
        validateInteractionPayload({
          userId: "user-1",
          blogId: "",
          interactionType: "READ",
        }),
        false
      );
    });

    it("should reject unrecognized interaction types", () => {
      assert.equal(
        validateInteractionPayload({
          userId: "user-1",
          blogId: "blog-1",
          interactionType: "DELETE_ACCOUNT",
        }),
        false
      );
    });
  });

  describe("2. Preference Vector Normalization & Geometry", () => {
    it("should normalize any non-zero vector to unit length (L2 norm = 1.0)", () => {
      const raw = new Array(VECTOR_DIMENSION).fill(2.5);
      const normalized = l2NormalizeVector(raw);

      assert.equal(normalized.length, VECTOR_DIMENSION);
      const norm = Math.sqrt(normalized.reduce((acc, v) => acc + v * v, 0));
      assert.ok(Math.abs(norm - 1.0) < 1e-4);
    });

    it("should handle empty and zero vectors gracefully", () => {
      assert.deepEqual(l2NormalizeVector([]), []);
      const zeroVec = new Array(VECTOR_DIMENSION).fill(0);
      assert.deepEqual(l2NormalizeVector(zeroVec), zeroVec);
    });
  });

  describe("3. Weighted Preference Aggregation", () => {
    it("should return empty interest vector when no interactions exist", () => {
      const result = calculateWeightedPreferenceVector([], new Map());
      assert.deepEqual(result.interestVector, []);
      assert.deepEqual(result.activeBlogIds, []);
      assert.deepEqual(result.interactedBlogIds, []);
    });

    it("should assign higher weight to LIKE (1.0) than READ (0.3)", () => {
      const blog1Id = "blog-like-heavy";
      const blog2Id = "blog-read-light";

      // blog1 vector points primarily along dimension 0
      const emb1 = new Array(VECTOR_DIMENSION).fill(0);
      emb1[0] = 1.0;

      // blog2 vector points primarily along dimension 1
      const emb2 = new Array(VECTOR_DIMENSION).fill(0);
      emb2[1] = 1.0;

      const embeddings = new Map<string, number[]>([
        [blog1Id, emb1],
        [blog2Id, emb2],
      ]);

      const interactions = [
        { blogId: blog1Id, interactionType: "LIKE" as const, timestamp: 1000 },
        { blogId: blog2Id, interactionType: "READ" as const, timestamp: 2000 },
      ];

      const { interestVector, activeBlogIds } = calculateWeightedPreferenceVector(
        interactions,
        embeddings
      );

      assert.equal(activeBlogIds.length, 2);
      // Because LIKE weight = 1.0 and READ weight = 0.3, dimension 0 should dominate dimension 1
      assert.ok(interestVector[0] > interestVector[1]);
      const ratio = interestVector[0] / interestVector[1];
      // Expected ratio: 1.0 / 0.3 ~= 3.333
      assert.ok(Math.abs(ratio - WEIGHT_LIKE / WEIGHT_READ) < 0.05);
    });

    it("should cancel positive contribution when blog is UNLIKED", () => {
      const blogId = "blog-retracted";
      const emb = createSyntheticEmbedding(1.0);
      const embeddings = new Map<string, number[]>([[blogId, emb]]);

      // User liked, then later unliked without ever reading
      const interactions = [
        { blogId, interactionType: "LIKE" as const, timestamp: 1000 },
        { blogId, interactionType: "UNLIKE" as const, timestamp: 2000 },
      ];

      const { interestVector, activeBlogIds, interactedBlogIds } =
        calculateWeightedPreferenceVector(interactions, embeddings);

      // Embedding is completely deactivated
      assert.equal(activeBlogIds.length, 0);
      assert.equal(interestVector.length, 0);
      // But still retained in interactedBlogIds so it can be excluded from re-recommending
      assert.ok(interactedBlogIds.includes(blogId));
    });

    it("should retain lower READ weight if an unliked blog was also READ", () => {
      const blogId = "blog-read-then-unliked";
      const emb = createSyntheticEmbedding(2.0);
      const embeddings = new Map<string, number[]>([[blogId, emb]]);

      const interactions = [
        { blogId, interactionType: "READ" as const, timestamp: 1000 },
        { blogId, interactionType: "LIKE" as const, timestamp: 2000 },
        { blogId, interactionType: "UNLIKE" as const, timestamp: 3000 },
      ];

      const { interestVector, activeBlogIds } = calculateWeightedPreferenceVector(
        interactions,
        embeddings
      );

      // Still active under READ weight (0.3)
      assert.equal(activeBlogIds.length, 1);
      assert.equal(interestVector.length, VECTOR_DIMENSION);
    });
  });

  describe("4. Idempotency & Duplicate Event Protection", () => {
    it("should not double-count duplicate LIKE events for the same blog", () => {
      const blogId = "blog-duplicated";
      const emb = createSyntheticEmbedding(3.0);
      const embeddings = new Map<string, number[]>([[blogId, emb]]);

      // Duplicate delivery of same LIKE event
      const duplicateInteractions = [
        { blogId, interactionType: "LIKE" as const, timestamp: 1000 },
        { blogId, interactionType: "LIKE" as const, timestamp: 1000 },
      ];

      const singleInteractions = [
        { blogId, interactionType: "LIKE" as const, timestamp: 1000 },
      ];

      const resDup = calculateWeightedPreferenceVector(duplicateInteractions, embeddings);
      const resSingle = calculateWeightedPreferenceVector(singleInteractions, embeddings);

      assert.deepEqual(resDup.interestVector, resSingle.interestVector);
      assert.equal(resDup.activeBlogIds.length, 1);
    });
  });
});
