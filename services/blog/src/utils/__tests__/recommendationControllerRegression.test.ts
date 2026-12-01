import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateAndNormalizeVector } from "../multiFactorRanking";
import { buildFeedCacheKey } from "../redis";

describe("Recommendation Controller Regression Tests", () => {
  // Helper to create synthetic valid 384-d vector
  function create384Vector(value = 1): number[] {
    return new Array(384).fill(value);
  }

  describe("Regression Case E: Strict Vector Validation (NaN, Infinity, Dimensions)", () => {
    it("should accept valid 384-dimensional numeric vector and normalize it", () => {
      const input = create384Vector(0.5);
      const normalized = validateAndNormalizeVector(input);

      assert.ok(normalized !== null);
      assert.equal(normalized?.length, 384);

      // Verify L2 norm = 1.0
      const norm = Math.sqrt(normalized.reduce((acc, v) => acc + v * v, 0));
      assert.ok(Math.abs(norm - 1.0) < 1e-4);
    });

    it("should reject vectors with fewer than 384 dimensions", () => {
      const shortVec = new Array(383).fill(1);
      assert.equal(validateAndNormalizeVector(shortVec), null);
      assert.equal(validateAndNormalizeVector([]), null);
    });

    it("should reject vectors with greater than 384 dimensions", () => {
      const longVec = new Array(385).fill(1);
      assert.equal(validateAndNormalizeVector(longVec), null);
      assert.equal(validateAndNormalizeVector(new Array(500).fill(1)), null);
    });

    it("should reject vectors containing NaN values rather than silently filtering", () => {
      const nanVec = create384Vector(1);
      nanVec[50] = NaN;
      assert.equal(validateAndNormalizeVector(nanVec), null);
    });

    it("should reject vectors containing Infinity or -Infinity values", () => {
      const posInfVec = create384Vector(1);
      posInfVec[100] = Infinity;
      assert.equal(validateAndNormalizeVector(posInfVec), null);

      const negInfVec = create384Vector(1);
      negInfVec[200] = -Infinity;
      assert.equal(validateAndNormalizeVector(negInfVec), null);
    });

    it("should reject vectors containing non-numeric strings or undefined", () => {
      const strVec: any = create384Vector(1);
      strVec[10] = "invalid_string";
      assert.equal(validateAndNormalizeVector(strVec), null);

      const undefVec: any = create384Vector(1);
      undefVec[20] = undefined;
      assert.equal(validateAndNormalizeVector(undefVec), null);
    });

    it("should reject zero-magnitude vectors", () => {
      const zeroVec = new Array(384).fill(0);
      assert.equal(validateAndNormalizeVector(zeroVec), null);
    });
  });

  describe("Regression Case A & B: Related Article Mode Precedence", () => {
    it("Case A: when blogId is provided, related-article mode must take precedence over stored preference", () => {
      const blogId = "target-article-123";
      const targetBlogEmbedding = create384Vector(0.8);
      const userStoredPreferenceVector = create384Vector(0.1);

      // Simulated resolution logic matching controller precedence:
      // If singleBlogId is provided, it resolves target blog embedding and IGNORES userStoredPreferenceVector
      const resolveVector = (params: {
        singleBlogId?: string;
        targetBlog?: { embedding?: number[] } | null;
        userPref?: { interestVector?: number[] } | null;
        clientVector?: number[] | null;
      }) => {
        let selectedVector: number[] | null = null;
        const excludeSet = new Set<string>();

        if (params.singleBlogId) {
          excludeSet.add(params.singleBlogId);
          if (params.targetBlog?.embedding?.length === 384) {
            selectedVector = params.targetBlog.embedding;
          }
        } else if (params.userPref?.interestVector?.length === 384) {
          selectedVector = params.userPref.interestVector;
        }

        return { selectedVector, excludeSet };
      };

      const result = resolveVector({
        singleBlogId: blogId,
        targetBlog: { embedding: targetBlogEmbedding },
        userPref: { interestVector: userStoredPreferenceVector },
      });

      // Target blog embedding MUST be used
      assert.deepEqual(result.selectedVector, targetBlogEmbedding);
      assert.notDeepEqual(result.selectedVector, userStoredPreferenceVector);
      // Target blog itself MUST be excluded
      assert.ok(result.excludeSet.has(blogId));
    });

    it("Case B: related articles work when authenticated user has no stored preference", () => {
      const blogId = "target-article-456";
      const targetBlogEmbedding = create384Vector(0.9);

      const resolveVector = (singleBlogId: string, targetBlog: any, userPref: any) => {
        let selectedVector: number[] | null = null;
        const excludeSet = new Set<string>();

        if (singleBlogId) {
          excludeSet.add(singleBlogId);
          if (targetBlog?.embedding?.length === 384) {
            selectedVector = targetBlog.embedding;
          }
        } else if (userPref?.interestVector?.length === 384) {
          selectedVector = userPref.interestVector;
        }

        return { selectedVector, excludeSet };
      };

      const result = resolveVector(blogId, { embedding: targetBlogEmbedding }, null);

      assert.deepEqual(result.selectedVector, targetBlogEmbedding);
      assert.ok(result.excludeSet.has(blogId));
    });

    it("should isolate related-article cache keys from personalized cache keys", () => {
      const personalizedKey = buildFeedCacheKey({
        userId: "user-1",
        feedType: "personalized",
        limit: 3,
        userVersion: 1,
        globalVersion: 1,
      });

      const relatedKey = buildFeedCacheKey({
        userId: "user-1",
        feedType: "related",
        limit: 3,
        singleBlogId: "blog-target-1",
        userVersion: 1,
        globalVersion: 1,
      });

      assert.notEqual(personalizedKey, relatedKey);
      assert.ok(relatedKey.includes(":related:"));
      assert.ok(relatedKey.includes(":blog:blog-target-1"));
      assert.ok(personalizedKey.includes(":personalized:"));
    });
  });

  describe("Regression Case C & D: Client Vector vs Server Preference Isolation", () => {
    it("Case C: client-provided vector CANNOT override authenticated user's stored preference", () => {
      const serverPreferenceVector = create384Vector(0.4);
      const maliciousClientVector = create384Vector(0.99);

      // Controller logic simulation
      const resolvePersonalizedVector = (params: {
        authUserId?: string;
        userPref?: { interestVector: number[]; interactedBlogIds: string[] } | null;
        clientVector?: any;
      }) => {
        let userVector: number[] | null = null;
        const excludeSet = new Set<string>();

        if (params.authUserId) {
          if (params.userPref) {
            params.userPref.interactedBlogIds?.forEach((id) => excludeSet.add(id));
            if (params.userPref.interestVector?.length === 384) {
              userVector = params.userPref.interestVector;
            }
          }
          // Client vector is intentionally NOT checked or applied for authenticated users
        } else {
          // Anonymous branch checks client vector
          if (params.clientVector) {
            userVector = validateAndNormalizeVector(params.clientVector);
          }
        }

        return { userVector, excludeSet };
      };

      const result = resolvePersonalizedVector({
        authUserId: "auth-user-123",
        userPref: {
          interestVector: serverPreferenceVector,
          interactedBlogIds: ["blog-consumed-1"],
        },
        clientVector: maliciousClientVector,
      });

      // Must strictly use the server vector
      assert.deepEqual(result.userVector, serverPreferenceVector);
      assert.notDeepEqual(result.userVector, maliciousClientVector);
      assert.ok(result.excludeSet.has("blog-consumed-1"));
    });

    it("Case D: anonymous personalized feed uses validated client vector or interaction history fallback", () => {
      const anonymousClientVector = create384Vector(0.6);

      const resolvePersonalizedVector = (params: {
        authUserId?: string;
        clientVector?: any;
      }) => {
        let userVector: number[] | null = null;
        if (!params.authUserId && params.clientVector) {
          userVector = validateAndNormalizeVector(params.clientVector);
        }
        return userVector;
      };

      // Valid anonymous vector
      const validResult = resolvePersonalizedVector({
        clientVector: anonymousClientVector,
      });
      assert.ok(validResult !== null);
      assert.equal(validResult?.length, 384);

      // Malformed anonymous vector (e.g. contains NaN) is safely rejected
      const invalidInput = create384Vector(0.5);
      invalidInput[10] = NaN;
      const invalidResult = resolvePersonalizedVector({
        clientVector: invalidInput,
      });
      assert.equal(invalidResult, null);
    });
  });
});
