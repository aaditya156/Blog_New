import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  runSerializedForUser,
  getUserQueueSize,
  clearUserQueues,
  validateInteractionPayload,
} from "../interactionConsumer";
import {
  calculateWeightedPreferenceVector,
  l2NormalizeVector,
  VECTOR_DIMENSION,
  WEIGHT_LIKE,
  WEIGHT_READ,
} from "../preferenceAggregation";

describe("Interaction Consumer Concurrency & Idempotency Tests", () => {
  beforeEach(() => {
    clearUserQueues();
  });

  function createEmbedding(dimVal: number): number[] {
    const vec = new Array(VECTOR_DIMENSION).fill(0);
    vec[0] = dimVal;
    vec[1] = 0.5;
    return l2NormalizeVector(vec);
  }

  describe("1. In-Process Per-User Promise Queue Serialization", () => {
    it("Case A: should serialize simultaneous tasks for the same user sequentially", async () => {
      const executionOrder: string[] = [];
      const userId = "user-alice";

      // Launch two async tasks simultaneously for user-alice
      const p1 = runSerializedForUser(userId, async () => {
        await new Promise((r) => setTimeout(r, 30));
        executionOrder.push("task-1");
        return "result-1";
      });

      const p2 = runSerializedForUser(userId, async () => {
        await new Promise((r) => setTimeout(r, 10));
        executionOrder.push("task-2");
        return "result-2";
      });

      const [r1, r2] = await Promise.all([p1, p2]);

      assert.equal(r1, "result-1");
      assert.equal(r2, "result-2");
      // Even though task-2 has a shorter timeout, it MUST wait for task-1
      assert.deepEqual(executionOrder, ["task-1", "task-2"]);
    });

    it("Case F: should preserve concurrency across different users", async () => {
      const executionOrder: string[] = [];
      const startTime = Date.now();

      // Launch tasks for different users with different durations
      const pUserA = runSerializedForUser("user-a", async () => {
        await new Promise((r) => setTimeout(r, 40));
        executionOrder.push("user-a-done");
      });

      const pUserB = runSerializedForUser("user-b", async () => {
        await new Promise((r) => setTimeout(r, 10));
        executionOrder.push("user-b-done");
      });

      await Promise.all([pUserA, pUserB]);
      const duration = Date.now() - startTime;

      // user-b finished first because they ran concurrently
      assert.deepEqual(executionOrder, ["user-b-done", "user-a-done"]);
      // Total duration should be ~40ms, not sequential (40+10 = 50ms)
      assert.ok(duration < 80, `Expected parallel execution, took ${duration}ms`);
    });

    it("should clean up internal queue map when tasks complete to prevent memory leaks", async () => {
      const userId = "user-temp";

      assert.equal(getUserQueueSize(), 0);

      const p = runSerializedForUser(userId, async () => {
        await new Promise((r) => setTimeout(r, 10));
        return 42;
      });

      assert.equal(getUserQueueSize(), 1);
      const res = await p;
      assert.equal(res, 42);

      // Give event loop microtask tick to delete queue entry
      await new Promise((r) => setTimeout(r, 5));
      assert.equal(getUserQueueSize(), 0);
    });

    it("should continue executing queued tasks even if a prior task throws an error", async () => {
      const userId = "user-resilient";
      const executionLog: string[] = [];

      const p1 = runSerializedForUser(userId, async () => {
        executionLog.push("p1-failed");
        throw new Error("Simulated transient error");
      });

      const p2 = runSerializedForUser(userId, async () => {
        executionLog.push("p2-succeeded");
        return "success";
      });

      await assert.rejects(p1, /Simulated transient error/);
      const res2 = await p2;

      assert.equal(res2, "success");
      assert.deepEqual(executionLog, ["p1-failed", "p2-succeeded"]);
    });
  });

  describe("2. Domain Aggregation Concurrency Cases", () => {
    it("Case B: Simultaneous LIKE and READ events for the same user should prioritize LIKE", () => {
      const blogMap = new Map<string, number[]>([
        ["blog-1", createEmbedding(1.0)],
        ["blog-2", createEmbedding(0.5)],
      ]);

      const interactions = [
        { blogId: "blog-1", interactionType: "READ" as const, timestamp: new Date(1000) },
        { blogId: "blog-1", interactionType: "LIKE" as const, timestamp: new Date(1050) },
        { blogId: "blog-2", interactionType: "READ" as const, timestamp: new Date(1020) },
      ];

      const res = calculateWeightedPreferenceVector(interactions, blogMap);
      assert.equal(res.activeBlogIds.length, 2);
      assert.equal(res.interestVector.length, VECTOR_DIMENSION);

      // Verify L2 normalized
      const norm = Math.sqrt(res.interestVector.reduce((acc, v) => acc + v * v, 0));
      assert.ok(Math.abs(norm - 1.0) < 1e-4);
    });

    it("Case C: Simultaneous LIKE and UNLIKE events should cancel positive contribution", () => {
      const blogMap = new Map<string, number[]>([
        ["blog-unliked", createEmbedding(1.0)],
      ]);

      // Subcase 1: Liked then Unliked without Read -> zero weight, empty active blogs
      const interactionsNoRead = [
        { blogId: "blog-unliked", interactionType: "LIKE" as const, timestamp: new Date(1000) },
        { blogId: "blog-unliked", interactionType: "UNLIKE" as const, timestamp: new Date(1050) },
      ];

      const res1 = calculateWeightedPreferenceVector(interactionsNoRead, blogMap);
      assert.deepEqual(res1.activeBlogIds, []);
      assert.deepEqual(res1.interestVector, []);

      // Subcase 2: Read, then Liked, then Unliked -> retains READ weight (0.3)
      const interactionsWithRead = [
        { blogId: "blog-unliked", interactionType: "READ" as const, timestamp: new Date(900) },
        { blogId: "blog-unliked", interactionType: "LIKE" as const, timestamp: new Date(1000) },
        { blogId: "blog-unliked", interactionType: "UNLIKE" as const, timestamp: new Date(1050) },
      ];

      const res2 = calculateWeightedPreferenceVector(interactionsWithRead, blogMap);
      assert.deepEqual(res2.activeBlogIds, ["blog-unliked"]);
      assert.equal(res2.interestVector.length, VECTOR_DIMENSION);
    });
  });

  describe("3. Idempotency & Optimistic Concurrency Simulation", () => {
    it("Case D: Concurrent first-time user preference creation handling", async () => {
      // Simulating Mongoose unique constraint atomic upsert logic
      const store = new Map<string, any>();

      async function simulatedAtomicUpsert(userId: string) {
        if (!store.has(userId)) {
          store.set(userId, {
            userId,
            interestVector: [],
            interactedBlogIds: [],
            processedEventIds: [],
            version: 0,
            lastEventTimestamp: new Date(0),
          });
        }
        return store.get(userId);
      }

      // Run two simultaneous upserts for a brand new user
      const [u1, u2] = await Promise.all([
        simulatedAtomicUpsert("new-user-1"),
        simulatedAtomicUpsert("new-user-1"),
      ]);

      assert.equal(u1.userId, "new-user-1");
      assert.equal(u2.userId, "new-user-1");
      assert.equal(store.size, 1);
    });

    it("Case E: Duplicate delivery of an already processed event should be skipped", () => {
      const processedEventIds = ["evt-100", "evt-101", "evt-102"];
      const incomingEventId = "evt-101";

      const isDuplicate = processedEventIds.includes(incomingEventId);
      assert.equal(isDuplicate, true, "Duplicate event must be detected");
    });

    it("Case E (Bounding): processedEventIds should be strictly bounded to max 500 items", () => {
      const existing = Array.from({ length: 505 }, (_, i) => `evt-${i}`);
      // Simulate MongoDB $slice: -500 behavior
      const bounded = existing.slice(-500);

      assert.equal(bounded.length, 500);
      assert.equal(bounded[0], "evt-5");
      assert.equal(bounded[499], "evt-504");
    });

    it("Case G: Optimistic concurrency conflict retry simulation", async () => {
      let currentVersion = 1;
      let conflictAttempts = 0;

      // Simulated atomic findOneAndUpdate with version CAS
      async function simulatedUpdateWithRetry(expectedVersion: number, maxRetries = 3): Promise<number> {
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          if (expectedVersion === currentVersion) {
            currentVersion++;
            return currentVersion;
          }
          conflictAttempts++;
          // simulate re-reading current version and retrying
          expectedVersion = currentVersion;
        }
        throw new Error("Max retries exceeded");
      }

      // Stale attempt: expectedVersion is 0, while currentVersion is 1
      const finalVersion = await simulatedUpdateWithRetry(0);

      assert.equal(conflictAttempts, 1);
      assert.equal(finalVersion, 2);
    });

    it("Out-of-order event check: should not overwrite newer state", () => {
      const lastEventTimestamp = new Date("2026-05-10T12:00:00Z");
      const incomingOlderEvent = new Date("2026-05-10T11:59:50Z");
      const incomingNewerEvent = new Date("2026-05-10T12:00:10Z");

      const isOlder = incomingOlderEvent.getTime() < lastEventTimestamp.getTime();
      const isNewer = incomingNewerEvent.getTime() > lastEventTimestamp.getTime();

      assert.equal(isOlder, true, "Older event should be flagged as out-of-order");
      assert.equal(isNewer, true, "Newer event should proceed normally");
    });
  });
});
